/**
 * mcp.maproll.io — the maproll MCP server's own edge.
 *
 * Routes:
 *   /mcp     the MCP server itself over streamable HTTP (worker/mcp.ts)
 *   /places  fronts the Supabase `search_locations` RPC
 *   /keys    mints, lists and revokes API keys for the editor
 *   /keys/revoked  public list of revoked, unexpired key ids (render API sync)
 *
 * Two reasons /places exists rather than the MCP server calling Supabase
 * directly:
 *
 *   1. No credential ships to clients. A stdio server runs on the user's
 *      machine; anything it holds, they hold.
 *   2. The backing store stays swappable. Published npm packages are pinned
 *      by whoever installed them, so a change of location data must not
 *      require every user to upgrade.
 */

import { KEY_TTL_DAYS, keyRecord, mintKey } from "./keys";
import { extractBearer, verifySupabaseJwt } from "./jwt";
import { handleMcp, MCP_CORS, type McpEnv } from "./mcp";
import { revocationsKnown, revokedKeyIds } from "./revocations";

export interface Env extends McpEnv {
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  /** Signs API keys. The render API verifies with the same secret. */
  MAPROLL_KEY_SECRET: string;
  /** Writes to api_keys on the caller's behalf; RLS forbids client inserts. */
  SUPABASE_SERVICE_ROLE_KEY: string;
  /** Per user, for POST /keys. */
  KEYS_MINT_LIMITER: RateLimit;
}

/**
 * Origins allowed to call /keys from a browser. /keys acts on a signed-in
 * user's account, so it answers the editor and local dev, not every site.
 */
const KEYS_ORIGINS = new Set(["https://app.maproll.io"]);
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function keysOrigin(request: Request): string | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  return KEYS_ORIGINS.has(origin) || LOCAL_ORIGIN.test(origin) ? origin : null;
}

/** Active keys one user may hold at once. Revoked and expired keys do not count. */
const MAX_ACTIVE_KEYS = 10;

type LocationKind = "country" | "region" | "city" | "airport";

const KINDS: readonly LocationKind[] = ["country", "region", "city", "airport"];

interface RpcRow {
  type: LocationKind;
  code: string | null;
  name: string;
  country_iso: string;
  country_name: string;
  region_iso: string | null;
  region_name: string | null;
  lat: number | string | null;
  lng: number | string | null;
}

/** CORS for the public routes. /keys builds its own, see keysCors. */
const PUBLIC_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "GET, OPTIONS",
};

/**
 * The editor calls /keys from the browser with an Authorization header and a
 * JSON body, which is a preflighted request. Without these the panel fails
 * with a bare "Failed to fetch" and no useful detail. An origin that is not
 * allowed gets no allow-origin header, so the browser refuses the response.
 */
function keysCors(request: Request): Record<string, string> {
  const origin = keysOrigin(request);
  return {
    ...(origin ? { "access-control-allow-origin": origin } : {}),
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    vary: "origin",
  };
}

const jsonResponse = (
  body: unknown,
  status = 200,
  cors: Record<string, string> = PUBLIC_CORS,
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // Place lookups are stable; let the edge absorb the repeats. /keys
      // answers are per-user and must never be cached.
      "cache-control":
        status === 200 && cors === PUBLIC_CORS ? "public, max-age=86400" : "no-store",
      ...cors,
    },
  });

const json = (body: unknown, status = 200): Response => jsonResponse(body, status);

/** Postgres numeric arrives as a string over PostgREST to keep precision. */
function toNumber(v: number | string | null): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Answer the preflight before any routing or auth: a browser sends it
    // without credentials, so requiring a token here would block every
    // cross-origin call the editor makes.
    if (request.method === "OPTIONS") {
      const cors =
        url.pathname === "/keys"
          ? keysCors(request)
          : url.pathname === "/mcp"
            ? MCP_CORS
            : PUBLIC_CORS;
      return new Response(null, {
        status: 204,
        headers: { ...cors, "access-control-max-age": "86400" },
      });
    }

    if (url.pathname === "/healthz") return json({ ok: true });

    if (url.pathname === "/mcp") {
      // find_places reaches /places in-process rather than over the network.
      const placesFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
        handlePlaces(new Request(input, init), env)) as typeof fetch;
      return handleMcp(request, env, ctx, placesFetch);
    }

    if (url.pathname === "/keys/revoked") {
      // Public, read-only: the render API polls it, having no database of its
      // own. See worker/revocations.ts for why publishing ids is harmless.
      if (request.method !== "GET") {
        return json({ error: "method_not_allowed", message: "GET only." }, 405);
      }
      const ids = [...(await revokedKeyIds(env))].sort();
      // Never had a good read: say so rather than publish an empty list the
      // API would take as "nothing is revoked". It keeps its last good copy.
      if (!revocationsKnown()) {
        return new Response(
          JSON.stringify({ error: "unavailable", message: "The revocation list could not be read. Retry shortly." }),
          {
            status: 503,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...PUBLIC_CORS },
          },
        );
      }
      return new Response(JSON.stringify({ revoked: ids }), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "public, max-age=60",
          ...PUBLIC_CORS,
        },
      });
    }

    if (url.pathname === "/keys") return handleKeys(request, env, url);

    if (url.pathname !== "/places") {
      return json({ error: "not_found", message: `No route for ${url.pathname}.` }, 404);
    }

    return handlePlaces(request, env);
  },
};

async function handlePlaces(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  const query = (url.searchParams.get("q") ?? "").trim();
  if (query.length < 2) {
    return json(
      { error: "invalid_query", message: "Pass ?q= with at least 2 characters." },
      400,
    );
  }

  const kind = url.searchParams.get("kind");
  if (kind && !KINDS.includes(kind as LocationKind)) {
    return json(
      {
        error: "invalid_kind",
        message: `Unknown kind "${kind}". Use one of: ${KINDS.join(", ")}.`,
      },
      400,
    );
  }

  const limitRaw = Number(url.searchParams.get("limit") ?? "10");
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(Math.trunc(limitRaw), 1), 25)
    : 10;

  // `types` is omitted rather than sent as null: an explicit JSON null
  // disables every type branch in the RPC, since function defaults do not
  // apply to arguments that were actually supplied.
  const args: Record<string, unknown> = { q: query, lang: "en", result_limit: limit };
  if (kind) args.types = [kind];

  let rows: RpcRow[];
  try {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/search_locations`, {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_ANON_KEY,
        authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      return json(
        { error: "upstream_error", message: `Location search failed (${res.status}).` },
        502,
      );
    }
    rows = (await res.json()) as RpcRow[];
  } catch {
    return json(
      { error: "upstream_unreachable", message: "Location search is unavailable." },
      502,
    );
  }

  return json({
    query,
    places: (rows ?? []).map((r) => ({
      name: r.name,
      kind: r.type,
      // Countries: ISO 3166-1 alpha-2. Regions: ISO 3166-2. Airports: IATA.
      // This is the id `create_map` and `add_layers` want.
      id: r.code,
      lat: toNumber(r.lat),
      lon: toNumber(r.lng),
      country: r.country_name,
      countryId: r.country_iso,
      region: r.region_name,
      regionId: r.region_iso,
    })),
  });
}


// --- API keys -------------------------------------------------------------
//
// Minting lives here rather than in the browser because it needs the signing
// secret, and here rather than in the render API because that repo holds no
// database. The editor calls this with the user's Supabase access token.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handleKeys(request: Request, env: Env, url: URL): Promise<Response> {
  const cors = keysCors(request);
  const json = (body: unknown, status = 200) => jsonResponse(body, status, cors);

  const token = extractBearer(request);
  if (!token) return json({ error: "unauthorized", message: "Sign in first." }, 401);

  const user = await verifySupabaseJwt(token, env.SUPABASE_URL);
  if (!user) {
    return json(
      { error: "unauthorized", message: "Your session has expired. Sign in again." },
      401,
    );
  }

  const db = (path: string, init: RequestInit = {}) =>
    fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
      ...init,
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    });

  if (request.method === "GET") {
    const res = await db(
      `api_keys?owner_id=eq.${user.sub}&select=id,name,prefix,created_at,last_used_at,expires_at,revoked_at&order=created_at.desc`,
    );
    if (!res.ok) return json({ error: "upstream_error", message: "Could not list keys." }, 502);
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    const now = Date.now();
    return json({
      keys: rows.map((r) => ({
        ...r,
        status: r.revoked_at
          ? "revoked"
          : new Date(String(r.expires_at)).getTime() <= now
            ? "expired"
            : "active",
      })),
    });
  }

  if (request.method === "POST") {
    let body: { name?: string };
    try {
      body = (await request.json()) as { name?: string };
    } catch {
      return json({ error: "invalid_json", message: "Body must be JSON." }, 400);
    }
    const name = (body.name ?? "").trim();
    if (name.length < 1 || name.length > 60) {
      return json(
        { error: "invalid_name", message: "Give the key a name, 1-60 characters." },
        400,
      );
    }

    // Minting is cheap to call and leaves a row behind, so it is throttled per
    // user and capped. Revoking a key frees a slot; expired keys free theirs.
    const { success } = await env.KEYS_MINT_LIMITER.limit({ key: user.sub });
    if (!success) {
      return json(
        { error: "rate_limited", message: "Too many keys minted just now. Wait a minute and try again." },
        429,
      );
    }
    const active = await db(
      `api_keys?owner_id=eq.${user.sub}&revoked_at=is.null&expires_at=gt.${new Date().toISOString()}&select=id`,
    );
    if (!active.ok) return json({ error: "upstream_error", message: "Could not check your keys." }, 502);
    if (((await active.json()) as unknown[]).length >= MAX_ACTIVE_KEYS) {
      return json(
        {
          error: "key_limit",
          message: `You already have ${MAX_ACTIVE_KEYS} active keys, the most one account can hold. Revoke one you no longer use, then mint again.`,
        },
        409,
      );
    }

    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + KEY_TTL_DAYS * 86_400_000);
    const key = await mintKey(
      // No owner id in the payload: it is published in every signed embed.
      { k: id, e: Math.floor(expiresAt.getTime() / 1000) },
      env.MAPROLL_KEY_SECRET,
    );
    const { prefix, tokenHash } = await keyRecord(key);

    const res = await db("api_keys", {
      method: "POST",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({
        id,
        owner_id: user.sub,
        name,
        prefix,
        token_hash: tokenHash,
        expires_at: expiresAt.toISOString(),
      }),
    });
    if (!res.ok) {
      return json({ error: "upstream_error", message: "Could not save the key." }, 502);
    }

    // The only time the full key is ever returned. It is not recoverable
    // afterwards — the table stores a hash for identification, not the token.
    return json({ key, id, name, prefix, expires_at: expiresAt.toISOString() }, 201);
  }

  if (request.method === "DELETE") {
    const id = url.searchParams.get("id") ?? "";
    // Validated, not just encoded: it is spliced into a PostgREST filter, where
    // a "," or ")" would start a new condition.
    if (!UUID.test(id)) {
      return json({ error: "invalid_request", message: "Pass ?id= with a key id." }, 400);
    }
    const res = await db(`api_keys?id=eq.${id}&owner_id=eq.${user.sub}`, {
      method: "PATCH",
      body: JSON.stringify({ revoked_at: new Date().toISOString() }),
    });
    if (!res.ok) return json({ error: "upstream_error", message: "Could not revoke." }, 502);
    // Both the hosted MCP server and the render API read /keys/revoked, each
    // caching it for a minute; published embeds also sit in caches for an hour.
    return json({
      revoked: true,
      note: "Revoked. It stops working within a few minutes; embeds already published under it get the wordmark back within an hour.",
    });
  }

  return json({ error: "method_not_allowed", message: `${request.method} not supported.` }, 405);
}
