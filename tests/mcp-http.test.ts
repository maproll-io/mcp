import { afterEach, describe, expect, it, vi } from "vitest";

import { mintKey } from "../worker/keys.js";
import { handleMcp, type McpEnv } from "../worker/mcp.js";
import { resetRevocationCache } from "../worker/revocations.js";

/**
 * POST /mcp through the Worker's handler, offline: the limiter is a counter,
 * the render API is stubbed, and find_places is never called.
 */

const SECRET = "mcp-http-test-secret";

function limiter(allow: number): RateLimit & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async limit({ key }: { key: string }) {
      calls.push(key);
      return { success: calls.length <= allow };
    },
  };
}

function env(anon = limiter(100), keyed = limiter(100)): McpEnv {
  return {
    MAPROLL_KEY_SECRET: SECRET,
    SUPABASE_URL: "https://proj.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "service",
    MCP_ANON_LIMITER: anon,
    MCP_KEY_LIMITER: keyed,
  };
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const noPlaces = (() => Promise.reject(new Error("unused"))) as typeof fetch;

function post(body: unknown, auth?: string): Request {
  return new Request("https://mcp.maproll.io/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      "cf-connecting-ip": "203.0.113.7",
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function result(res: Response): Promise<any> {
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(line ? line.slice(6) : text);
}

const createMap = (id = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "create_map", arguments: { scope: "world", highlight: ["FR"] } },
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetRevocationCache();
});

/** The render API answers with a PNG; Supabase answers the revocation list. */
function stubRender(revoked: string[] = []) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/rest/v1/api_keys")
        ? Response.json(revoked.map((id) => ({ id })))
        : new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } }),
    ),
  );
}

describe("POST /mcp", () => {
  it("answers initialize and tools/list without auth", async () => {
    const init = await handleMcp(
      post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      }),
      env(),
      ctx,
      noPlaces,
    );
    expect(init.status).toBe(200);
    expect((await result(init)).result.serverInfo.name).toBe("maproll");

    const list = await handleMcp(post({ jsonrpc: "2.0", id: 2, method: "tools/list" }), env(), ctx, noPlaces);
    const names = (await result(list)).result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(["create_map", "add_layers", "find_places", "describe_options"]);
  });

  it("returns unsigned URLs to an anonymous caller", async () => {
    stubRender();
    const res = await handleMcp(post(createMap()), env(), ctx, noPlaces);
    const url = (await result(res)).result.structuredContent.svg_url as string;
    expect(url).toContain("src=mcp");
    expect(url).not.toMatch(/[?&]k=/);
  });

  it("signs URLs for a valid key", async () => {
    stubRender();
    const key = await mintKey({ k: "00000000-0000-4000-8000-000000000001", e: 4_000_000_000 }, SECRET);
    const res = await handleMcp(post(createMap(), key), env(), ctx, noPlaces);
    expect((await result(res)).result.structuredContent.svg_url).toMatch(/[?&]k=[^&]+&t=[^&]+$/);
  });

  it("rejects an invalid or expired key with 401 instead of serving it anonymously", async () => {
    const forged = await mintKey({ k: "x", e: 4_000_000_000 }, "some-other-secret");
    const expired = await mintKey({ k: "x", e: 1 }, SECRET);
    for (const bad of ["mr_live_abc.def", "sk-not-ours", forged, expired]) {
      const res = await handleMcp(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, bad), env(), ctx, noPlaces);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toMatch(/^Bearer error="invalid_token"/);
    }
  });

  it("rejects a revoked key even though its signature is valid", async () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    stubRender([id]);
    const key = await mintKey({ k: id, e: 4_000_000_000 }, SECRET);
    const res = await handleMcp(post(createMap(), key), env(), ctx, noPlaces);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { message: string }).message).toMatch(/was revoked/);
  });

  it("limits anonymous callers per IP and keyed callers per key, separately", async () => {
    stubRender();
    const anon = limiter(1);
    const keyed = limiter(1);
    const e = env(anon, keyed);
    const key = await mintKey({ k: "00000000-0000-4000-8000-000000000002", e: 4_000_000_000 }, SECRET);

    expect((await handleMcp(post(createMap()), e, ctx, noPlaces)).status).toBe(200);
    const limited = await handleMcp(post(createMap()), e, ctx, noPlaces);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await result(limited)).error.message).toMatch(/Retry after 60 seconds/);

    // The anonymous bucket being empty does not touch the key's.
    expect((await handleMcp(post(createMap(), key), e, ctx, noPlaces)).status).toBe(200);
    expect(anon.calls).toEqual(["ip:203.0.113.7", "ip:203.0.113.7"]);
    expect(keyed.calls).toEqual(["key:00000000-0000-4000-8000-000000000002"]);
  });

  it("counts tools/call only, so the handshake survives a full bucket", async () => {
    const anon = limiter(0);
    const res = await handleMcp(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }), env(anon), ctx, noPlaces);
    expect(res.status).toBe(200);
    expect(anon.calls).toEqual([]);
  });
});
