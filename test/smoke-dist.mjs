// Runtime smoke test for the built package on every Node version the
// package supports (engines: >=18), including versions the dev toolchain
// no longer runs on. Run after `npm run build`: node test/smoke-dist.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const esm = await import("../dist/index.js");
const cjs = createRequire(import.meta.url)("../dist/index.cjs");

for (const [name, mod] of [
  ["esm", esm],
  ["cjs", cjs],
]) {
  assert.equal(typeof mod.CartIQ, "function", `${name}: CartIQ export`);
  assert.equal(typeof mod.VERSION, "string", `${name}: VERSION export`);

  let seen;
  const fetch = async (url, init) => {
    seen = { url: String(url), init };
    return new Response(JSON.stringify({ hits: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const client = new mod.CartIQ({ apiKey: "test-key", fetch, maxRetries: 0 });
  const result = await client.search({ q: "usb-c charger", limit: 1 });
  assert.deepEqual(result.hits, [], `${name}: search result`);
  assert.match(seen.url, /q=usb-c\+charger|q=usb-c%20charger/, `${name}: query string`);
}

console.log(`dist smoke test passed on Node ${process.version}`);
