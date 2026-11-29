import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildUrl, parseUrl } from "@maproll/map-url";

import {
  canonicalizeQuery,
  keyExpiresAt,
  keyExpiryWarning,
  signUrl,
  stripSignature,
} from "../src/sign.js";

const SECRET = "sign-test-secret";

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const payloadOf = (claims: Record<string, unknown>) =>
  b64url(Buffer.from(JSON.stringify(claims)));

/** A key the way the maproll edge mints one. */
function mint(claims: Record<string, unknown> = { k: "kid", u: "uid", e: 4_000_000_000 }): string {
  const payload = payloadOf(claims);
  return `mr_live_${payload}.${b64url(createHmac("sha256", SECRET).update(payload).digest())}`;
}

/**
 * An independent reimplementation of the render API's `verifyUrlToken`, held
 * deliberately separate from src/sign.ts. This is the test that matters: the
 * signer and the verifier live in different repos, and if their
 * canonicalisation drifts, keyed embeds lose the entitlement silently and every
 * published map starts carrying the wordmark again.
 */
function verifyAsApiWould(url: string, secret = SECRET): boolean {
  const search = url.slice(url.indexOf("?") + 1);
  const pairs = search.split("&").filter(Boolean);
  const k = pairs.find((p) => p.startsWith("k="))?.slice(2);
  const t = pairs.find((p) => p.startsWith("t="))?.slice(2);
  if (!k || !t) return false;

  const canonical = pairs
    .filter((p) => !p.startsWith("k=") && !p.startsWith("t="))
    .sort()
    .join("&");
  const keySignature = b64url(createHmac("sha256", secret).update(k).digest());
  return t === b64url(createHmac("sha256", keySignature).update(canonical).digest());
}

describe("signUrl", () => {
  const url = "https://api.maproll.io/map.svg?scope=world&data=US%3A200%2CCN%3A150&src=mcp";

  it("produces a token the API's verifier accepts", async () => {
    expect(verifyAsApiWould(await signUrl(url, mint()))).toBe(true);
  });

  it("leaves the existing query byte-for-byte intact", async () => {
    // The signature covers these bytes. Re-serialising through URLSearchParams
    // would re-encode them and invalidate every token ever minted.
    const signed = await signUrl(url, mint());
    expect(signed.startsWith(`${url}&k=`)).toBe(true);
  });

  it("survives the encodings a real map URL carries", async () => {
    const real = buildUrl(
      {
        scope: "world",
        data: "US:200:#ff0000,DE:95",
        title: "Coffee consumption per capita",
        legendTitle: "kg / person",
        theme: "dark",
      } as never,
      { base: "https://api.maproll.io", extraQuery: { src: "mcp" } },
    );
    expect(verifyAsApiWould(await signUrl(real, mint()))).toBe(true);
  });

  it("binds the token to this map and no other", async () => {
    const signed = await signUrl(url, mint());
    expect(verifyAsApiWould(signed.replace("data=US%3A200", "data=US%3A999"))).toBe(false);
  });

  it("is a no-op without a key", async () => {
    expect(await signUrl(url, undefined)).toBe(url);
  });

  it("is a no-op for a key that is not a maproll key", async () => {
    // A misconfigured env var must cost the wordmark, not the map.
    for (const bad of ["", "sk-whatever", "mr_live_", "mr_live_abc", "mr_live_.sig"]) {
      expect(await signUrl(url, bad)).toBe(url);
    }
  });

  it("signs a URL that has no query at all, verifiably", async () => {
    // Both sides canonicalise this to "": the signer before k/t exist, the
    // verifier after. Asserting the round trip, not just the shape, is what
    // catches the two disagreeing.
    const bare = "https://api.maproll.io/map.svg";
    const signed = await signUrl(bare, mint());
    expect(signed).toMatch(/^https:\/\/api\.maproll\.io\/map\.svg\?k=/);
    expect(verifyAsApiWould(signed)).toBe(true);
  });
});

describe("canonicalizeQuery", () => {
  it("sorts pairs and drops the token's own two", async () => {
    expect(canonicalizeQuery("https://x/map.svg?theme=dark&scope=world&k=a&t=b")).toBe(
      "scope=world&theme=dark",
    );
  });

  it("does not decode", async () => {
    expect(canonicalizeQuery("?title=a%20b")).toBe("title=a%20b");
  });
});

describe("stripSignature", () => {
  it("removes only k and t", async () => {
    expect(stripSignature("https://x/map.svg?scope=world&k=a&t=b&theme=dark")).toBe(
      "https://x/map.svg?scope=world&theme=dark",
    );
  });

  it("drops the whole query when nothing else is left", async () => {
    expect(stripSignature("https://x/map.svg?k=a&t=b")).toBe("https://x/map.svg");
  });

  it("leaves an unsigned URL alone", async () => {
    const url = "https://x/map.svg?scope=world";
    expect(stripSignature(url)).toBe(url);
  });
});

describe("round-tripping a signed URL through add_layers", () => {
  it("drops the old token on parse, so the next call re-signs cleanly", async () => {
    // parseUrl keeps only map params. If it ever carried k/t through, buildUrl
    // would re-emit a token signed over the *previous* query — valid-looking
    // and wrong.
    const signed = await signUrl(
      "https://api.maproll.io/map.svg?scope=world&data=US%3A1&src=mcp",
      mint(),
    );
    const parsed = parseUrl(signed);
    expect(parsed.params).not.toHaveProperty("k");
    expect(parsed.params).not.toHaveProperty("t");
  });
});

describe("keyExpiryWarning", () => {
  const DAY = 86_400_000;
  const now = 1_800_000_000_000;
  const keyExpiring = (inDays: number) => mint({ k: "kid", e: Math.floor((now + inDays * DAY) / 1000) });

  it("reads the expiry out of the key's public payload", () => {
    expect(keyExpiresAt(keyExpiring(30))).toBe(Math.floor((now + 30 * DAY) / 1000) * 1000);
    expect(keyExpiresAt(undefined)).toBeNull();
    expect(keyExpiresAt("mr_live_notbase64json.sig")).toBeNull();
  });

  it("stays quiet with no key or more than 14 days left", () => {
    expect(keyExpiryWarning(undefined, now)).toBeNull();
    expect(keyExpiryWarning(keyExpiring(15), now)).toBeNull();
  });

  it("warns inside 14 days and says what happens next", () => {
    expect(keyExpiryWarning(keyExpiring(3), now)).toMatch(/expires in 3 days.*wordmark/);
    expect(keyExpiryWarning(keyExpiring(0.5), now)).toMatch(/expires in 1 day\./);
  });

  it("says so once it has expired", () => {
    expect(keyExpiryWarning(keyExpiring(-1), now)).toMatch(/has expired/);
  });
});
