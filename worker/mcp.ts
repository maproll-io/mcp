/**
 * POST /mcp — the maproll MCP server over streamable HTTP.
 *
 * Stateless: every request gets a fresh server from the same factory the
 * stdio entry uses. Nothing needs a session, because the map URL is the
 * state; add_layers takes the previous svg_url and returns the next one.
 *
 * Auth is optional, matching stdio:
 *   - no Authorization header → anonymous; maps carry the wordmark
 *   - `Bearer mr_live_…` that verifies → URLs come back signed, wordmark-free
 *   - any other bearer → 401, rather than quietly serving it as anonymous
 *     and leaving the caller to wonder why the wordmark is back
 *
 * Rate limits count tools/call only. That is what costs a render; initialize,
 * tools/list and resource reads are cheap, and limiting them would only break
 * the handshake for clients that reconnect often.
 */

import {
  createMcpHandler,
  type AuthInfo,
  type McpHttpHandler,
} from "@modelcontextprotocol/server";

import { createServer } from "../src/server.js";
import { extractBearer } from "./jwt";
import { verifyKey, type VerifyResult } from "./keys";
import { revokedKeyIds } from "./revocations";

export interface McpEnv {
  MAPROLL_KEY_SECRET: string;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  /** Per client IP, for anonymous calls. */
  MCP_ANON_LIMITER: RateLimit;
  /** Per key id, for keyed calls. */
  MCP_KEY_LIMITER: RateLimit;
}

/** The limiter period, in seconds. Workers rate limits only take 10 or 60. */
const LIMIT_PERIOD_S = 60;

/** Where /mcp's CORS headers are built; the preflight in index.ts uses them too. */
export const MCP_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers":
    "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version, retry-after",
} as const;

let handler: McpHttpHandler | undefined;

/**
 * Built once per isolate. placesFetch reaches /places in-process; it only
 * closes over env, which is the same for every request an isolate serves.
 */
function mcpHandler(placesFetch: typeof fetch): McpHttpHandler {
  return (handler ??= createMcpHandler(
    (ctx) => createServer({ apiKey: ctx.authInfo?.token, placesFetch }),
    { legacy: "stateless" },
  ));
}

export async function handleMcp(
  request: Request,
  env: McpEnv,
  ctx: ExecutionContext,
  placesFetch: typeof fetch,
): Promise<Response> {
  let authInfo: AuthInfo | undefined;
  let keyId: string | undefined;

  const token = extractBearer(request);
  if (token !== null) {
    const result = await verifyKey(token, env.MAPROLL_KEY_SECRET);
    if (!result.ok) return unauthorized(result.reason);
    // The signature cannot say a key was revoked; the api_keys row can.
    if ((await revokedKeyIds(env)).has(result.payload.k)) return unauthorized("revoked");
    keyId = result.payload.k;
    authInfo = {
      token,
      clientId: keyId,
      scopes: [],
      expiresAt: result.payload.e,
    };
  }

  if (request.method === "POST") {
    const calls = await countToolCalls(request);
    if (calls > 0) {
      const limiter = keyId ? env.MCP_KEY_LIMITER : env.MCP_ANON_LIMITER;
      const bucket = keyId
        ? `key:${keyId}`
        : `ip:${request.headers.get("cf-connecting-ip") ?? "unknown"}`;
      // A batch spends one slot per call in it, so a batch cannot be used to
      // slip ten renders through as one request.
      for (let i = 0; i < calls; i += 1) {
        const { success } = await limiter.limit({ key: bucket });
        if (!success) return rateLimited(Boolean(keyId));
      }
      if (keyId) ctx.waitUntil(touchKey(keyId, env));
    }
  }

  const res = await mcpHandler(placesFetch).fetch(request, authInfo ? { authInfo } : {});
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(MCP_CORS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * How many tools/call messages the body holds. Read from a clone, so the
 * handler still gets an unread body. Anything unparseable counts as zero and
 * is left for the handler to reject.
 */
async function countToolCalls(request: Request): Promise<number> {
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return 0;
  }
  const messages = Array.isArray(body) ? body : [body];
  return messages.filter(
    (m) => typeof m === "object" && m !== null && (m as { method?: unknown }).method === "tools/call",
  ).length;
}

type Rejection = Exclude<VerifyResult, { ok: true }>["reason"] | "revoked";

function unauthorized(reason: Rejection): Response {
  const why =
    reason === "expired"
      ? "This maproll API key has expired. Mint a new one at https://app.maproll.io (account menu → API keys)."
      : reason === "revoked"
        ? "This maproll API key was revoked. Mint a new one at https://app.maproll.io (account menu → API keys), or send no Authorization header to use maproll anonymously."
        : "This is not a valid maproll API key. Use a key minted at https://app.maproll.io (account menu → API keys), or send no Authorization header to use maproll anonymously.";
  return new Response(JSON.stringify({ error: "invalid_token", message: why }), {
    status: 401,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // Header values are bytes, not UTF-8: keep the arrow out of them.
      "www-authenticate": `Bearer error="invalid_token", error_description="${why.replace(/"/g, "'").replace(/→/g, ">")}"`,
      ...MCP_CORS,
    },
  });
}

function rateLimited(keyed: boolean): Response {
  const message = keyed
    ? `Too many map requests for this API key. Retry after ${LIMIT_PERIOD_S} seconds.`
    : `Too many map requests from this address. Retry after ${LIMIT_PERIOD_S} seconds, or use a maproll API key for a limit of your own.`;
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }),
    {
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "retry-after": String(LIMIT_PERIOD_S),
        ...MCP_CORS,
      },
    },
  );
}

/** Key ids written recently by this isolate, so a busy key is not one write per call. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const touched = new Map<string, number>();
const TOUCH_EVERY_MS = 10 * 60_000;

/**
 * Record that a key was used. Only calls through this endpoint can be seen:
 * a stdio server signs URLs locally and the render API verifies them without
 * a lookup, so last_used_at means "last used on the hosted MCP server".
 */
async function touchKey(keyId: string, env: McpEnv): Promise<void> {
  if (!UUID.test(keyId)) return;
  const now = Date.now();
  if ((touched.get(keyId) ?? 0) > now - TOUCH_EVERY_MS) return;
  touched.set(keyId, now);
  try {
    await fetch(`${env.SUPABASE_URL}/rest/v1/api_keys?id=eq.${keyId}`, {
      method: "PATCH",
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        "content-type": "application/json",
        prefer: "return=minimal",
      },
      body: JSON.stringify({ last_used_at: new Date(now).toISOString() }),
    });
  } catch {
    // Bookkeeping, not a reason to fail the call.
  }
}
