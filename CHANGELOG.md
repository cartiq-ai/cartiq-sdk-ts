# Changelog

## [Unreleased]

- Headers are merged case-insensitively, so a custom `Authorization`, `Accept` or `X-Request-Id` is no longer sent twice (#24).
- `rateLimit` is only reported for integer `x-ratelimit-*` headers; a blank header no longer reads as 0 (#31).
- Negative or non-finite `maxRetries`, `maxRetryDelayMs` and `timeoutMs` throw `RangeError` instead of retrying forever or disabling waits (#25).
- Handle rejected async `onResponse` hooks without losing successful responses (#26).

- Add `@cartiq/sdk/ai` to expose CartIQ tools to the Vercel AI SDK with optional peers.
- CI smoke-tests the built package on Node.js 18 and 20, Bun and Deno, in addition to the full suite on Node.js 22 and 24.

## 0.1.0

- First release: a typed client for every `/markets/{jurisdiction}/v1/<tool>` route,
  `CartIQError` with the API's closed code set, automatic retries for `backoff` and
  `after_header` refusals, ESM and CommonJS builds.
