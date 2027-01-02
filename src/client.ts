import { CartIQError, errorFromResponse } from "./errors.js";
import type {
  AlternativesParams,
  AlternativesResult,
  AssortmentGapParams,
  AssortmentGapResult,
  BrandBriefParams,
  BrandBriefResult,
  BrowseParams,
  BrowseResult,
  CompareParams,
  CompareResult,
  DescribeResult,
  GapsParams,
  GapsResult,
  LookupParams,
  LookupResult,
  MarketMapParams,
  MarketMapResult,
  OffersParams,
  OffersResult,
  PositionParams,
  PositionResult,
  PriceHistoryParams,
  PriceHistoryResult,
  ProductParams,
  ProductResult,
  ResolveParams,
  ResolveResult,
  SearchParams,
  SearchResult,
  ToolName,
  TrendParams,
  TrendResult,
  WhitespaceParams,
  WhitespaceResult,
  WhyNotParams,
  WhyNotResult,
} from "./types.js";
import { VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://serve.cartiq.net";
export const DEFAULT_MARKET = "sg";

/** A value a query parameter may take. Arrays are sent as repeated keys. */
export type QueryValue = string | number | boolean | readonly (string | number | boolean)[];
export type QueryParams = Record<string, QueryValue | null | undefined>;

export interface RateLimit {
  /** Requests allowed in the answering replica's window (`x-ratelimit-limit`). */
  limit: number;
  /** Requests left in that window (`x-ratelimit-remaining`). */
  remaining: number;
}

/** Metadata about one HTTP exchange, passed to {@link CartIQOptions.onResponse}. */
export interface ResponseInfo {
  tool: string;
  market: string;
  url: string;
  status: number;
  /** `x-request-id`; quote it when reporting a problem. */
  requestId: string | undefined;
  rateLimit: RateLimit | undefined;
  /** 0 for the first try, 1 for the first retry, ... */
  attempt: number;
}

export interface CartIQOptions {
  /** API key. Defaults to the `CARTIQ_API_KEY` environment variable where one exists. */
  apiKey?: string | undefined;
  /** Market (jurisdiction) id such as `sg` or `us`. Defaults to `CARTIQ_MARKET`, then `sg`. */
  market?: string | undefined;
  /** API origin. Defaults to `CARTIQ_API_URL`, then `https://serve.cartiq.net`. */
  baseUrl?: string | undefined;
  /** A `fetch` implementation. Defaults to the global one. */
  fetch?: typeof fetch | undefined;
  /** Per-attempt timeout in milliseconds. Default 30 000. `0` disables it. */
  timeoutMs?: number | undefined;
  /** Automatic retries for `backoff` and `after_header` refusals. Default 2. */
  maxRetries?: number | undefined;
  /**
   * Longest wait the client will sleep before a retry, in milliseconds. A `retry-after`
   * longer than this is not waited for: the error is thrown with `retryAfter` set.
   * Default 60 000.
   */
  maxRetryDelayMs?: number | undefined;
  /** Extra headers sent with every request. */
  headers?: Record<string, string> | undefined;
  /**
   * Called after each response, including refusals and retries. Async hooks run
   * without blocking the request. Rejections are logged. Synchronous throws propagate.
   */
  onResponse?: ((info: ResponseInfo) => void | Promise<void>) | undefined;
}

export interface RequestOptions {
  /** Abort the call (including any pending retry). */
  signal?: AbortSignal | undefined;
  /** Override the client's per-attempt timeout. */
  timeoutMs?: number | undefined;
  /** Override the client's retry budget. */
  maxRetries?: number | undefined;
  /** Sent as `x-request-id` (1-64 letters, digits, `-`, `_`, `.`), so your logs and ours agree. */
  requestId?: string | undefined;
}

/** What the API accepts as `x-request-id`. */
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

interface ResolvedOptions {
  apiKey: string | undefined;
  market: string;
  baseUrl: string;
  fetch: typeof fetch;
  timeoutMs: number;
  maxRetries: number;
  maxRetryDelayMs: number;
  headers: Record<string, string>;
  onResponse: ((info: ResponseInfo) => void | Promise<void>) | undefined;
}

const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 8_000;

function checkNonNegative(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
  if (name === "maxRetries" && !Number.isInteger(value)) {
    throw new RangeError(`${name} must be an integer`);
  }
  return value;
}

function env(name: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const value = proc?.env?.[name];
  return value === undefined || value === "" ? undefined : value;
}

/** Serialize query parameters. Arrays become repeated keys; `null`/`undefined` are dropped. */
export function toSearchParams(params: QueryParams | undefined): URLSearchParams {
  const out = new URLSearchParams();
  if (!params) return out;
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value as readonly (string | number | boolean)[]) {
        out.append(key, String(item));
      }
    } else {
      out.append(key, String(value));
    }
  }
  return out;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function intHeader(headers: Headers, name: string): number | undefined {
  const value = headers.get(name)?.trim();
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Client for the CartIQ market API. One method per tool; each call is
 * `GET /markets/{market}/v1/<tool>`.
 *
 * ```ts
 * const cartiq = new CartIQ({ apiKey: process.env.CARTIQ_API_KEY });
 * const { hits } = await cartiq.search({ q: "usb-c charger", limit: 5 });
 * ```
 */
export class CartIQ {
  readonly #options: ResolvedOptions;

  constructor(options: CartIQOptions = {}) {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new TypeError("No fetch implementation found: pass `fetch` in the CartIQ options.");
    }
    this.#options = {
      apiKey: options.apiKey ?? env("CARTIQ_API_KEY"),
      market: options.market ?? env("CARTIQ_MARKET") ?? DEFAULT_MARKET,
      baseUrl: (options.baseUrl ?? env("CARTIQ_API_URL") ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
      fetch: fetchImpl,
      timeoutMs: checkNonNegative("timeoutMs", options.timeoutMs ?? 30_000),
      maxRetries: checkNonNegative("maxRetries", options.maxRetries ?? 2),
      maxRetryDelayMs: checkNonNegative("maxRetryDelayMs", options.maxRetryDelayMs ?? 60_000),
      headers: { ...options.headers },
      onResponse: options.onResponse,
    };
  }

  /** The market (jurisdiction) this client calls. */
  get jurisdiction(): string {
    return this.#options.market;
  }

  /** The API origin this client calls. */
  get baseUrl(): string {
    return this.#options.baseUrl;
  }

  /** A client with the same settings, scoped to another market: `cartiq.market("us")`. */
  market(jurisdiction: string): CartIQ {
    return new CartIQ({ ...this.#options, market: jurisdiction });
  }

  /**
   * Call any tool by name. The typed methods below are thin wrappers over this; use it for a
   * tool newer than this SDK.
   */
  async request<T = unknown>(
    tool: ToolName | (string & {}),
    params?: QueryParams,
    options: RequestOptions = {},
  ): Promise<T> {
    if (options.requestId !== undefined && !REQUEST_ID.test(options.requestId)) {
      throw new TypeError("requestId must be 1-64 characters from A-Z a-z 0-9 - _ .");
    }
    const o = this.#options;
    const market = o.market;
    const query = toSearchParams(params).toString();
    const url = `${o.baseUrl}/markets/${encodeURIComponent(market)}/v1/${encodeURIComponent(tool)}${query ? `?${query}` : ""}`;
    const headers: Record<string, string> = {
      accept: "application/json",
      ...o.headers,
    };
    if (o.apiKey) headers.authorization = `Bearer ${o.apiKey}`;
    if (options.requestId) headers["x-request-id"] = options.requestId;
    if (!("user-agent" in lowerKeys(headers)) && isServerRuntime()) {
      headers["user-agent"] = `cartiq-sdk-ts/${VERSION}`;
    }

    const maxRetries = checkNonNegative("maxRetries", options.maxRetries ?? o.maxRetries);
    const timeoutMs = checkNonNegative("timeoutMs", options.timeoutMs ?? o.timeoutMs);

    for (let attempt = 0; ; attempt++) {
      let error: CartIQError;
      try {
        return (await this.#once(
          tool,
          market,
          url,
          headers,
          timeoutMs,
          options.signal,
          attempt,
        )) as T;
      } catch (err) {
        if (!(err instanceof CartIQError)) throw err;
        error = err;
      }
      if (attempt >= maxRetries || !error.retryable) throw error;
      const delay = this.#retryDelay(error, attempt);
      if (delay === undefined) throw error;
      await sleep(delay, options.signal);
    }
  }

  async #once(
    tool: string,
    market: string,
    url: string,
    headers: Record<string, string>,
    timeoutMs: number,
    userSignal: AbortSignal | undefined,
    attempt: number,
  ): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : undefined;
    const onAbort = () => controller.abort(userSignal?.reason);
    if (userSignal?.aborted) throw userSignal.reason;
    userSignal?.addEventListener("abort", onAbort, { once: true });

    try {
      let response: Response;
      try {
        response = await this.#options.fetch(url, {
          method: "GET",
          headers,
          signal: controller.signal,
        });
      } catch (cause) {
        if (userSignal?.aborted) throw userSignal.reason;
        if (timedOut) {
          throw new CartIQError({
            code: "client_timeout",
            message: `No response within ${timeoutMs} ms`,
            status: 0,
            retry: "backoff",
            cause,
          });
        }
        throw new CartIQError({
          code: "connection_error",
          message: `Request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          status: 0,
          retry: "backoff",
          cause,
        });
      }

      const requestId = response.headers.get("x-request-id") ?? undefined;
      const limit = intHeader(response.headers, "x-ratelimit-limit");
      const remaining = intHeader(response.headers, "x-ratelimit-remaining");
      const hook = this.#options.onResponse?.({
        tool,
        market,
        url,
        status: response.status,
        requestId,
        rateLimit:
          limit !== undefined && remaining !== undefined ? { limit, remaining } : undefined,
        attempt,
      });

      if (hook) {
        Promise.resolve(hook).catch((error) => {
          console.warn("CartIQ: onResponse hook rejected", error);
        });
      }

      let text: string;
      try {
        text = await response.text();
      } catch (cause) {
        if (userSignal?.aborted) throw userSignal.reason;
        throw new CartIQError({
          code: timedOut ? "client_timeout" : "connection_error",
          message: "The response body could not be read",
          status: response.status,
          retry: "backoff",
          requestId,
          cause,
        });
      }
      if (!response.ok) throw errorFromResponse(response.status, response.headers, text);
      try {
        return JSON.parse(text);
      } catch (cause) {
        throw new CartIQError({
          code: "unexpected_response",
          message: `HTTP ${response.status} with a body that is not JSON`,
          status: response.status,
          retry: "never",
          requestId,
          body: text,
          cause,
        });
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      userSignal?.removeEventListener("abort", onAbort);
    }
  }

  /** Milliseconds to wait before the next try, or `undefined` to give up now. */
  #retryDelay(error: CartIQError, attempt: number): number | undefined {
    const max = this.#options.maxRetryDelayMs;
    if (error.retry === "after_header" && error.retryAfter !== undefined) {
      const ms = error.retryAfter * 1000;
      return ms > max ? undefined : ms;
    }
    // Exponential backoff with jitter: a random wait in [base/2, base].
    const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt);
    return Math.min(max, base / 2 + Math.random() * (base / 2));
  }

  // ---------------------------------------------------------------- tools

  /** Search the resolved catalog. 1 x catalog_read. */
  search(params: SearchParams, options?: RequestOptions): Promise<SearchResult> {
    return this.request("search", params, options);
  }

  /** The market's query grammar: hard vs soft facets, filterable columns, tools. Free. */
  describe(options?: RequestOptions): Promise<DescribeResult> {
    return this.request("describe", undefined, options);
  }

  /** Supply side of a market, cell by cell. 5 x graph_traversal. */
  marketMap(params?: MarketMapParams, options?: RequestOptions): Promise<MarketMapResult> {
    return this.request("market_map", params, options);
  }

  /** Ranked market gaps, each with its evidence. 5 x graph_traversal. */
  gaps(params?: GapsParams, options?: RequestOptions): Promise<GapsResult> {
    return this.request("gaps", params, options);
  }

  /** Resolve a messy title or product name to a canonical SKU, or refuse. 1 x catalog_read. */
  resolve(params: ResolveParams, options?: RequestOptions): Promise<ResolveResult> {
    return this.request("resolve", params, options);
  }

  /** Barcode (GTIN) to product. 1 x catalog_read. */
  lookup(params: LookupParams, options?: RequestOptions): Promise<LookupResult> {
    return this.request("lookup", params, options);
  }

  /** Products carrying one tag (category, hard facet or brand). 1 x catalog_read. */
  browse(params: BrowseParams, options?: RequestOptions): Promise<BrowseResult> {
    return this.request("browse", params, options);
  }

  /** One product by SKU id. 1 x catalog_read. */
  product(params: ProductParams, options?: RequestOptions): Promise<ProductResult> {
    return this.request("product", params, options);
  }

  /** Where one SKU sits in its market. 5 x graph_traversal. */
  position(params: PositionParams, options?: RequestOptions): Promise<PositionResult> {
    return this.request("position", params, options);
  }

  /** Products that compete with this one. 5 x graph_traversal. */
  alternatives(params: AlternativesParams, options?: RequestOptions): Promise<AlternativesResult> {
    return this.request("alternatives", params, options);
  }

  /** Align 2-50 products on the facet vocabulary. 5 x graph_traversal. */
  compare(params: CompareParams, options?: RequestOptions): Promise<CompareResult> {
    return this.request("compare", params, options);
  }

  /** Why a merchant listing did or did not resolve, with a fix. 5 x graph_traversal. */
  whyNot(params: WhyNotParams, options?: RequestOptions): Promise<WhyNotResult> {
    return this.request("why_not", params, options);
  }

  /** How supply and demand moved between published epochs. 5 x graph_traversal. */
  trend(params?: TrendParams, options?: RequestOptions): Promise<TrendResult> {
    return this.request("trend", params, options);
  }

  /** Markets people ask for and nobody serves. 5 x graph_traversal. */
  whitespace(params?: WhitespaceParams, options?: RequestOptions): Promise<WhitespaceResult> {
    return this.request("whitespace", params, options);
  }

  /** Offers for one SKU: item price, shipping, delivered price. 1 x catalog_read. */
  offers(params: OffersParams, options?: RequestOptions): Promise<OffersResult> {
    return this.request("offers", params, options);
  }

  /** A SKU's dated prices over the last `days` days. 3 x history_read. */
  priceHistory(params: PriceHistoryParams, options?: RequestOptions): Promise<PriceHistoryResult> {
    return this.request("price_history", params, options);
  }

  /** What a brand could make, per category, against its peers. 5 x graph_traversal. */
  brandBrief(params: BrandBriefParams, options?: RequestOptions): Promise<BrandBriefResult> {
    return this.request("brand_brief", params, options);
  }

  /** What overlapping merchants carry that you do not. 5 x graph_traversal. */
  assortmentGap(
    params: AssortmentGapParams,
    options?: RequestOptions,
  ): Promise<AssortmentGapResult> {
    return this.request("assortment_gap", params, options);
  }
}

function lowerKeys(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

/** Browsers refuse a custom user-agent header; only set one outside them. */
function isServerRuntime(): boolean {
  return typeof (globalThis as { document?: unknown }).document === "undefined";
}
