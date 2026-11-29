import { afterEach, describe, expect, it, vi } from "vitest";

import { searchPlaces } from "../src/places.js";

afterEach(() => vi.unstubAllGlobals());

const failWith = (err: Error) => vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(err)));

describe("searchPlaces errors", () => {
  it("says a timeout is a timeout, and that a retry is worth it", async () => {
    failWith(new DOMException("The operation timed out.", "TimeoutError"));
    await expect(searchPlaces("Suez")).rejects.toThrow(/did not answer within 20s\. Try again/);
  });

  it("says an unreachable lookup could not be reached", async () => {
    failWith(new TypeError("fetch failed"));
    await expect(searchPlaces("Suez")).rejects.toThrow(/Could not reach the maproll place lookup/);
  });

  it("uses the configured endpoint", async () => {
    const fetch = vi.fn(async () => Response.json({ places: [] }));
    vi.stubGlobal("fetch", fetch);
    await searchPlaces("Suez", { placesUrl: "http://127.0.0.1:8795/places" });
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toMatch(/^http:\/\/127\.0\.0\.1:8795\/places\?q=Suez/);
  });
});
