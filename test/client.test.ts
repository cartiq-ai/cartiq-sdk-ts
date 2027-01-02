import { afterEach, describe, expect, it, vi } from "vitest";
import { CartIQ, DEFAULT_BASE_URL, toSearchParams } from "../src/index.js";
import { client, json, mockFetch, refusal } from "./helpers.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("request building", () => {
  it("calls GET /markets/{market}/v1/<tool> on the base URL", async () => {
    const { cartiq, calls } = client();
    await cartiq.product({ sku_id: "sku-1" });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.init.method).toBe("GET");
    expect(call.url.origin).toBe("https://api.example.com");
    expect(call.url.pathname).toBe("/markets/sg/v1/product");
    expect(call.url.searchParams.get("sku_id")).toBe("sku-1");
  });

  it("sends the key as a bearer token", async () => {
    const { cartiq, calls } = client({ apiKey: "k_123" });
    await cartiq.describe();
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer k_123");
    expect(calls[0]!.headers.get("accept")).toBe("application/json");
  });

  it("omits authorization when there is no key", async () => {
    vi.stubEnv("CARTIQ_API_KEY", "");
    const mock = mockFetch(json({}));
    const cartiq = new CartIQ({ fetch: mock.fetch, baseUrl: "https://api.example.com" });
    await cartiq.describe();
    expect(mock.calls[0]!.headers.has("authorization")).toBe(false);
  });

  it("serializes arrays as repeated keys and drops undefined", async () => {
    const { cartiq, calls } = client();
    await cartiq.search({
      q: "usb c charger",
      facets: ["connector=usb-c", "wattage=65w"],
      filters: ["price_minor<=5000"],
      in_stock: true,
      limit: 5,
      region: undefined,
    });
    const params = calls[0]!.url.searchParams;
    expect(params.get("q")).toBe("usb c charger");
    expect(params.getAll("facets")).toEqual(["connector=usb-c", "wattage=65w"]);
    expect(params.getAll("filters")).toEqual(["price_minor<=5000"]);
    expect(params.get("in_stock")).toBe("true");
    expect(params.get("limit")).toBe("5");
    expect(params.has("region")).toBe(false);
  });

  it("sends compare's sku_ids as repeated keys", async () => {
    const { cartiq, calls } = client();
    await cartiq.compare({ sku_ids: ["a", "b", "c"] });
    expect(calls[0]!.url.search).toBe("?sku_ids=a&sku_ids=b&sku_ids=c");
  });

  it("toSearchParams handles booleans, numbers, null and empty input", () => {
    expect(toSearchParams(undefined).toString()).toBe("");
    expect(
      toSearchParams({ a: false, b: 0, c: null, d: undefined, e: ["x y", 1] }).toString(),
    ).toBe("a=false&b=0&e=x+y&e=1");
  });

  it("forwards a caller request id and extra headers", async () => {
    const { cartiq, calls } = client({ headers: { "x-app": "demo" } });
    await cartiq.describe({ requestId: "req-42" });
    expect(calls[0]!.headers.get("x-request-id")).toBe("req-42");
    expect(calls[0]!.headers.get("x-app")).toBe("demo");
  });

  it.each(["abc-123_x.y", "a".repeat(64)])("sends the valid request id %s", async (requestId) => {
    const { cartiq, calls } = client();
    await cartiq.describe({ requestId });
    expect(calls[0]!.headers.get("x-request-id")).toBe(requestId);
  });

  it.each(["", "has space", "a\nb", "a\n", "a".repeat(65)])(
    "rejects the invalid request id %j before sending",
    async (requestId) => {
      const { cartiq, calls } = client();
      await expect(cartiq.describe({ requestId })).rejects.toThrow(
        new TypeError("requestId must be 1-64 characters from A-Z a-z 0-9 - _ ."),
      );
      expect(calls).toHaveLength(0);
    },
  );

  it("strips a trailing slash from the base URL and encodes the market", async () => {
    const { cartiq, calls } = client({ baseUrl: "https://api.example.com/", market: "a/b" });
    await cartiq.describe();
    expect(calls[0]!.url.pathname).toBe("/markets/a%2Fb/v1/describe");
  });

  it("returns the parsed body", async () => {
    const body = { sku_id: "s", title: "T", facets: [], images: [] };
    const { cartiq } = client({}, json(body));
    await expect(cartiq.product({ sku_id: "s" })).resolves.toEqual(body);
  });
});

describe("configuration", () => {
  it("defaults to production and sg", () => {
    vi.stubEnv("CARTIQ_MARKET", "");
    vi.stubEnv("CARTIQ_API_URL", "");
    const cartiq = new CartIQ({ fetch: mockFetch(json({})).fetch });
    expect(cartiq.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(DEFAULT_BASE_URL).toBe("https://serve.cartiq.net");
    expect(cartiq.jurisdiction).toBe("sg");
  });

  it("reads CARTIQ_API_KEY, CARTIQ_MARKET and CARTIQ_API_URL", async () => {
    vi.stubEnv("CARTIQ_API_KEY", "env-key");
    vi.stubEnv("CARTIQ_MARKET", "jp");
    vi.stubEnv("CARTIQ_API_URL", "https://env.example.com");
    const mock = mockFetch(json({}));
    const cartiq = new CartIQ({ fetch: mock.fetch });
    await cartiq.describe();
    expect(mock.calls[0]!.url.href).toBe("https://env.example.com/markets/jp/v1/describe");
    expect(mock.calls[0]!.headers.get("authorization")).toBe("Bearer env-key");
  });

  it("explicit options win over the environment", () => {
    vi.stubEnv("CARTIQ_MARKET", "jp");
    const cartiq = new CartIQ({ market: "us", fetch: mockFetch(json({})).fetch });
    expect(cartiq.jurisdiction).toBe("us");
  });

  it("market() scopes a copy without changing the original", async () => {
    const { cartiq, calls } = client();
    const us = cartiq.market("us");
    expect(us).toBeInstanceOf(CartIQ);
    expect(us.jurisdiction).toBe("us");
    expect(cartiq.jurisdiction).toBe("sg");
    await us.search({ q: "kettle" });
    await cartiq.search({ q: "kettle" });
    expect(calls.map((c) => c.url.pathname)).toEqual([
      "/markets/us/v1/search",
      "/markets/sg/v1/search",
    ]);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer test-key");
  });

  it("request() calls a tool by name", async () => {
    const { cartiq, calls } = client();
    await cartiq.request("future_tool", { a: 1 });
    expect(calls[0]!.url.pathname).toBe("/markets/sg/v1/future_tool");
  });

  it("reports a rejected async hook without losing the response", async () => {
    const unhandled = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    process.on("unhandledRejection", unhandled);
    try {
      const { cartiq } = client({
        onResponse: async () => {
          throw new Error("metrics offline");
        },
      });
      await expect(cartiq.describe()).resolves.toEqual({});
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      warn.mockRestore();
    }
  });

  it("calls an async hook once per attempt", async () => {
    const attempts: number[] = [];
    const { cartiq } = client(
      {
        onResponse: async ({ attempt }) => {
          attempts.push(attempt);
        },
      },
      refusal("unavailable", 503),
      json({ ok: true }),
    );
    await expect(cartiq.describe()).resolves.toEqual({ ok: true });
    expect(attempts).toEqual([0, 1]);
  });

  it("propagates synchronous hook errors", async () => {
    const error = new Error("hook failed");
    const { cartiq } = client({
      onResponse: () => {
        throw error;
      },
    });
    await expect(cartiq.describe()).rejects.toBe(error);
  });

  it("reports response metadata through onResponse", async () => {
    const seen: unknown[] = [];
    const { cartiq } = client(
      {
        onResponse: (info) => {
          seen.push(info);
        },
      },
      json({}, 200, {
        "x-request-id": "rid-1",
        "x-ratelimit-limit": "60",
        "x-ratelimit-remaining": "59",
      }),
    );
    await cartiq.describe();
    expect(seen).toEqual([
      {
        tool: "describe",
        market: "sg",
        url: "https://api.example.com/markets/sg/v1/describe",
        status: 200,
        requestId: "rid-1",
        rateLimit: { limit: 60, remaining: 59 },
        attempt: 0,
      },
    ]);
  });

  describe.each(["x-ratelimit-limit", "x-ratelimit-remaining"])("%s", (name) => {
    it.each([
      ["10", 10],
      [" 10 ", 10],
      ["0", 0],
      ["0010", 10],
      [undefined, undefined],
      ["", undefined],
      ["   ", undefined],
      ["1.5", undefined],
      ["1e3", undefined],
      ["-1", undefined],
      ["+1", undefined],
      ["0x10", undefined],
      ["1 0", undefined],
      ["10, 20", undefined],
      ["NaN", undefined],
      ["Infinity", undefined],
      ["9".repeat(400), undefined],
    ])("reports the expected rate limit for %j", async (value, expected) => {
      const headers: Record<string, string> = {
        "x-ratelimit-limit": "60",
        "x-ratelimit-remaining": "59",
      };
      if (value === undefined) delete headers[name];
      else headers[name] = value;
      const onResponse = vi.fn();
      const { cartiq, calls } = client({ onResponse }, json({ ok: true }, 200, headers));

      await expect(cartiq.describe()).resolves.toEqual({ ok: true });

      expect(calls).toHaveLength(1);
      expect(onResponse).toHaveBeenCalledTimes(1);
      expect(onResponse.mock.calls[0]![0].rateLimit).toEqual(
        expected === undefined
          ? undefined
          : {
              limit: name === "x-ratelimit-limit" ? expected : 60,
              remaining: name === "x-ratelimit-remaining" ? expected : 59,
            },
      );
    });
  });
});
