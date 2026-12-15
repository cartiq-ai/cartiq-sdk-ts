// Smoke-test the built package in runtimes outside Node.js.
// Run after the CI build artifact has been downloaded:
//   bun run test/smoke-runtime.mjs
//   deno run --allow-env test/smoke-runtime.mjs
import { CartIQ, DEFAULT_BASE_URL, DEFAULT_MARKET, VERSION } from "../dist/index.js";

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Runtime smoke test failed: ${message}`);
  }
}

const environment = globalThis.process?.env;
const expectedApiKey = environment?.CARTIQ_API_KEY;
const expectedMarket = environment?.CARTIQ_MARKET || DEFAULT_MARKET;
const expectedBaseUrl = (
  environment?.CARTIQ_API_URL || DEFAULT_BASE_URL
).replace(/\/+$/, "");

let request;
const fetch = async (input, init = {}) => {
  request = {
    url: new URL(String(input)),
    init,
    headers: new Headers(init.headers),
  };

  return new Response(JSON.stringify({ hits: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

const client = new CartIQ({ fetch, maxRetries: 0 });
const result = await client.search(
  { q: "runtime smoke test", limit: 1 },
  { requestId: "runtime-smoke" },
);

assert(Array.isArray(result.hits), "search response should contain hits");
assert(result.hits.length === 0, "stubbed search response should be empty");
assert(request !== undefined, "fetch should be called");
assert(request.init.method === "GET", "request should use GET");
assert(
  request.url.href ===
    `${expectedBaseUrl}/markets/${encodeURIComponent(expectedMarket)}/v1/search?q=runtime+smoke+test&limit=1`,
  `unexpected request URL: ${request.url.href}`,
);
assert(
  request.headers.get("authorization") ===
    (expectedApiKey ? `Bearer ${expectedApiKey}` : null),
  "environment-based API key handling should be safe and consistent",
);
assert(
  request.headers.get("accept") === "application/json",
  "request should include the JSON accept header",
);
assert(
  request.headers.get("x-request-id") === "runtime-smoke",
  "request ID should be forwarded",
);
assert(
  request.headers.get("user-agent") === `cartiq-sdk-ts/${VERSION}`,
  "server runtimes should receive the SDK user-agent",
);

console.log(`CartIQ SDK smoke test passed on ${globalThis.Bun ? "Bun" : "Deno"}.`);
