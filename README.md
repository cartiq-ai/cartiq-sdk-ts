# @cartiq/sdk

[![CI](https://github.com/cartiq-ai/cartiq-sdk-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/cartiq-ai/cartiq-sdk-ts/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/cartiq-ai/cartiq-sdk-ts)](LICENSE)

TypeScript client for the [CartIQ](https://www.cartiq.net) market API: grounded product search,
barcode lookup, offers, price history and market intelligence over resolved commerce catalogs.

- Zero runtime dependencies. Uses the global `fetch`. CI runs the full suite on Node.js 22/24
  and smoke-tests the built package on Node.js 18/20, Bun and Deno. Browser and edge runtimes
  are not currently included in CI.
- One typed method per tool. Parameter and result types are generated from the API's OpenAPI
  contract (`spec/openapi.json`).
- Typed errors carrying the API's closed set of refusal codes, plus automatic retries where the
  contract says a retry helps.
- ESM and CommonJS builds with type declarations.

## Runtime support

CI verifies the built package in these environments:

- **Node.js 22 and 24:** lint, typecheck, tests and production build.
- **Node.js 18 and 20:** smoke test against the built package.
- **Bun and Deno:** smoke test against the same built package, using a stubbed `fetch` so no API key or network request is needed.

Browsers and Cloudflare Workers are not currently covered by CI. Their support should be verified with a dedicated browser or Workers runtime harness before being described as tested.

## Install

```sh
npm install @cartiq/sdk
```

## Get a key

Create an API key at [www.cartiq.net](https://www.cartiq.net), then export it:

```sh
export CARTIQ_API_KEY=...
```

## Quick start

```ts
import { CartIQ } from "@cartiq/sdk";

const cartiq = new CartIQ(); // reads CARTIQ_API_KEY; market defaults to "sg"

const { hits, facet_coverage, exhaustive } = await cartiq.search({
  q: "usb-c charger 65w",
  facets: ["connector=usb-c"],
  in_stock: true,
  limit: 5,
});

for (const hit of hits) {
  console.log(hit.sku_id, hit.title, hit.price_minor);
}
```

Every call is `GET https://serve.cartiq.net/markets/{market}/v1/<tool>`.

## Configuration

```ts
const cartiq = new CartIQ({
  apiKey: "...",            // default: CARTIQ_API_KEY
  market: "sg",             // default: CARTIQ_MARKET, then "sg"
  baseUrl: "https://serve.cartiq.net", // default: CARTIQ_API_URL, then this
  timeoutMs: 30_000,        // per attempt; 0 disables
  maxRetries: 2,            // automatic retries for retryable refusals
  maxRetryDelayMs: 60_000,  // never sleep longer than this before a retry
  fetch: customFetch,       // default: globalThis.fetch
  headers: { "x-app": "my-agent" },
  onResponse: (info) => console.debug(info.requestId, info.rateLimit),
});
```

The environment variables are read only where `process.env` exists (Node, Bun, Deno with
compat). In browsers and edge runtimes pass the options explicitly, and keep keys on a server.

### Markets

A client is scoped to one market (jurisdiction). `market()` returns a copy scoped to another,
sharing every other setting:

```ts
const sg = new CartIQ();
const us = sg.market("us");

await us.product({ sku_id: "..." }); // GET /markets/us/v1/product
```

## Tools

| method | tool | price |
|---|---|---|
| `search({ q, ... })` | `search` | 1 x catalog_read |
| `describe()` | `describe` | free |
| `resolve({ q })` | `resolve` | 1 x catalog_read |
| `lookup({ gtin })` | `lookup` | 1 x catalog_read |
| `browse({ tag, ... })` | `browse` | 1 x catalog_read |
| `product({ sku_id })` | `product` | 1 x catalog_read |
| `offers({ sku_id })` | `offers` | 1 x catalog_read |
| `priceHistory({ sku_id, days })` | `price_history` | 3 x history_read |
| `compare({ sku_ids })` | `compare` | 5 x graph_traversal |
| `marketMap({ category })` | `market_map` | 5 x graph_traversal |
| `gaps({ category })` | `gaps` | 5 x graph_traversal |
| `trend({ category })` | `trend` | 5 x graph_traversal |
| `whitespace({ category })` | `whitespace` | 5 x graph_traversal |
| `position({ sku_id })` | `position` | 5 x graph_traversal |
| `alternatives({ sku_id })` | `alternatives` | 5 x graph_traversal |
| `whyNot({ merchant, url })` | `why_not` | 5 x graph_traversal |
| `brandBrief({ brand })` | `brand_brief` | 5 x graph_traversal |
| `assortmentGap({ merchant })` | `assortment_gap` | 5 x graph_traversal |

Prices are the metered units each operation's `x-price` documents in the spec. A refusal is never
billed. Call `describe()` first: it is free and tells you which facets are hard (enforced) and
which are soft (refused as filters), which columns can be filtered and sorted, and which tools
the market serves.

List parameters (`facets`, `filters`, `sku_ids`) are sent as repeated query keys:

```ts
await cartiq.compare({ sku_ids: ["sku-a", "sku-b", "sku-c"] });
// GET /markets/sg/v1/compare?sku_ids=sku-a&sku_ids=sku-b&sku_ids=sku-c
```

Some results are unions that say what kind of answer you got. Narrow them before use:

```ts
const result = await cartiq.lookup({ gtin: "0012345678905" });
if (result.resolved && "sku_id" in result) {
  console.log(result.sku_id, result.title);
} else if ("refusal" in result) {
  console.log("not resolved:", result.refusal, result.candidates);
}
```

`request(tool, params)` calls any tool by name, for tools newer than this SDK.

Each method accepts a final `RequestOptions` argument: `{ signal, timeoutMs, maxRetries,
requestId }`. A `requestId` is sent as `x-request-id`, so your logs and the API's agree.

## Vercel AI SDK

Install the optional peers in your application with `npm install ai zod@^4.3.0`.
The regular `@cartiq/sdk` import works without either package.

```ts
import { CartIQ } from "@cartiq/sdk";
import { cartiqTools } from "@cartiq/sdk/ai";

const tools = cartiqTools(new CartIQ(), { only: ["search", "price_history"] });
```

Pass `tools` to `generateText` or `streamText`. Use API tool names in `only`.
Omit it for all tools or pass `[]` for none. Descriptions and input constraints
come from the bundled OpenAPI spec. The client supplies the market and handles retries.
An API refusal becomes a `{ code, error }` tool result the model can act on.
Connection failures, timeouts and unexpected responses still throw.

[Run the multi-step example](examples/ai-sdk.ts) with `CARTIQ_API_KEY` and
`AI_GATEWAY_API_KEY` set. It calls external services and can incur usage charges.

## Errors

Every refusal is thrown as a `CartIQError`:

```ts
import { CartIQError } from "@cartiq/sdk";

try {
  await cartiq.product({ sku_id: "nope" });
} catch (err) {
  if (err instanceof CartIQError) {
    err.code;       // "not_in_epoch", "invalid_key", "rate_limited", ...
    err.status;     // 404
    err.retry;      // "never" | "after_header" | "backoff" | "after_publication"
    err.requestId;  // x-request-id: quote it when reporting a problem
    err.retryAfter; // seconds, when the response carried retry-after
  }
}
```

Branch on `code`; `message` is a sentence for a person and its wording may change. The full code
table, with each code's status and retry hint, is exported as `ERROR_CODES`.

The SDK adds three codes of its own, with `status` `0` when no response arrived:
`connection_error`, `client_timeout`, and `unexpected_response` (a response that is not the API's
`{code, error}` shape, such as a proxy's HTML error page).

### Retries

| hint | what the client does |
|---|---|
| `backoff` | retries up to `maxRetries` times with exponential backoff and jitter (0.5 s, 1 s, 2 s, ... capped at 8 s) |
| `after_header` | waits for `retry-after`, then retries; if that wait exceeds `maxRetryDelayMs` it throws at once with `retryAfter` set |
| `never` | throws at once |
| `after_publication` | throws at once: the market does not serve this tool yet |

Connection failures and client timeouts are retried like `backoff`. All tools are read-only `GET`
requests, so a retry is safe.

### Market readiness

A market whose catalog is still loading answers `503 jurisdiction_not_ready` (a `backoff` code).
The client retries it `maxRetries` times and then throws, so check for that code if you call a
market that may not be live yet.

## Rate limits and request ids

Every response carries `x-request-id` and, on success, `x-ratelimit-limit` and
`x-ratelimit-remaining`. Limits are per serving replica. Read them with `onResponse`:

```ts
const cartiq = new CartIQ({
  onResponse: ({ tool, status, requestId, rateLimit }) => {
    if (rateLimit && rateLimit.remaining < 5) console.warn("slow down", tool, rateLimit);
  },
});
```

## Types

Parameter and result types are exported by name (`SearchParams`, `SearchResult`, `Hit`,
`Decision`, `OffersResult`, ...). The raw generated `paths`, `operations` and `components` types
are exported too.

## Development

```sh
npm ci
npm run generate   # regenerate src/generated/openapi.ts from spec/openapi.json
npm run lint
npm run typecheck
npm test
npm run build
```

`spec/openapi.json` is a vendored copy of the API contract. To update it, replace the file and
run `npm run generate`; the test suite fails if a tool path in the spec has no client method or
if the error table drifts from the spec.

## Releasing

Contributors: add a short entry under `## [Unreleased]` in your PR.

Maintainers: confirm ownership of the `@cartiq` scope and package first. If the package
doesn't exist, coordinate the initial publication with the scope owner. Protect the `npm`
GitHub environment for release tags. In the package's [trusted publisher settings](https://docs.npmjs.com/trusted-publishers/),
allow `npm publish` from `cartiq-ai/cartiq-sdk-ts`, workflow `release.yml`, environment
`npm`. Set the repository variable `NPM_TRUSTED_PUBLISHING` to `true` when ready.
Validate the new connection with a release within two days. No npm write secret is needed.

1. Move the `## [Unreleased]` entries in [CHANGELOG.md](CHANGELOG.md) into a new `## [X.Y.Z] - YYYY-MM-DD` section (the brackets matter: the release workflow looks for `## [X.Y.Z]`), and bump `version` in `package.json`.
2. Tag the release commit `vX.Y.Z` and push the tag (`git tag vX.Y.Z && git push origin vX.Y.Z`).
3. The workflow checks the package version, runs tests and builds the tarball before creating the GitHub Release. Missing release notes block the release. With publishing enabled, the `npm` job uploads that tarball (`next` for prereleases, `latest` for stable versions). Otherwise the npm job is skipped.

## License

MIT. See [LICENSE](LICENSE).
