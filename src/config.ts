/**
 * What a server instance needs from whoever hosts it. Passed through the
 * factory rather than read from process.env, so the stdio entry (env vars)
 * and the Worker (a bearer key per request) can each supply their own.
 */
export interface ServerConfig {
  /**
   * A maproll API key (`mr_live_…`), minted in the editor at app.maproll.io.
   * With one, returned URLs are signed (see sign.ts) and the wordmark becomes
   * the caller's to set; without one, every map carries it. Anonymous is a
   * supported mode — the server never demands a key.
   */
  apiKey?: string | undefined;
  /** Place-lookup endpoint. Defaults to the maproll edge. */
  placesUrl?: string | undefined;
  /**
   * How to reach placesUrl. The Worker passes its own /places handler here:
   * a Worker fetching its own custom domain is a needless round trip at best.
   */
  placesFetch?: typeof fetch | undefined;
}
