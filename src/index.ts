#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { createServer } from "./server.js";

// The only file that reads the environment. Everything under it takes config
// through the factory, so the same code runs in the Worker.
const config = {
  apiKey: process.env.MAPROLL_API_KEY,
  placesUrl: process.env.MAPROLL_PLACES_URL,
};

serveStdio(() => createServer(config), {
  // stdout carries the protocol; diagnostics must go to stderr or the client
  // sees a corrupted JSON-RPC stream.
  onerror: (err) => console.error("[maproll-mcp]", err),
});
