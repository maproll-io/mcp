/**
 * Which API keys are revoked.
 *
 * A key is a signed statement, so the signature alone says nothing about
 * revocation; the api_keys row does. This reads the ids of keys that are
 * revoked but not yet expired (an expired key fails verification anyway, so
 * the list stays bounded by the 90-day key lifetime).
 *
 * Two consumers:
 *   - /mcp, which refuses a revoked bearer key
 *   - the render API, which has no database and syncs this list in the
 *     background from GET /keys/revoked
 *
 * Key ids are not secret: every signed embed carries its key's id in the
 * public `k` payload. Publishing which ids are revoked reveals nothing new.
 */

export interface RevocationEnv {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
}

/** How long an isolate trusts its copy. Revocation takes effect within this. */
export const REVOCATION_TTL_MS = 60_000;

let cached: { ids: Set<string>; at: number; good: boolean } | null = null;

/**
 * Whether this isolate has ever read the list successfully. Until it has, the
 * empty set it falls back to is a guess, not an answer: /keys/revoked must
 * not publish it, or the render API would replace a good list with nothing.
 */
export function revocationsKnown(): boolean {
  return cached?.good === true;
}

/**
 * The revoked ids, at most REVOCATION_TTL_MS old. Fails open: if Supabase
 * cannot be read, the last list (or an empty one) is used, because what a key
 * buys is a map without the wordmark — not worth taking the MCP server down
 * over a database blip.
 */
export async function revokedKeyIds(env: RevocationEnv, now: number = Date.now()): Promise<Set<string>> {
  if (cached && now - cached.at < REVOCATION_TTL_MS) return cached.ids;
  try {
    const res = await fetch(
      `${env.SUPABASE_URL}/rest/v1/api_keys?revoked_at=not.is.null&expires_at=gt.${new Date(now).toISOString()}&select=id`,
      {
        headers: {
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        },
      },
    );
    if (!res.ok) throw new Error(`api_keys ${res.status}`);
    const rows = (await res.json()) as Array<{ id: string }>;
    cached = { ids: new Set(rows.map((r) => r.id)), at: now, good: true };
  } catch {
    // Keep serving the previous list; retry on the next call after a short
    // pause rather than on every request.
    cached = {
      ids: cached?.ids ?? new Set(),
      at: now - REVOCATION_TTL_MS + 10_000,
      good: cached?.good ?? false,
    };
  }
  return cached.ids;
}

/** Tests only: forget the isolate's copy. */
export function resetRevocationCache(): void {
  cached = null;
}
