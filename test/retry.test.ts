import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CartIQ, CartIQError } from "../src/index.js";
import { client, json, refusal } from "./helpers.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function settle<T>(promise: Promise<T>): Promise<T | CartIQError> {
  const caught = promise.catch((e: CartIQError) => e);
  await vi.runAllTimersAsync();
  return caught;
}

describe("numeric options", () => {
  const invalidNumbers = [NaN, Infinity, -Infinity, -1, -5];

  for (const name of ["maxRetries", "maxRetryDelayMs", "timeoutMs"] as const) {
    it.each(invalidNumbers)(`rejects client ${name}: %s before fetch`, (value) => {
      const fetch = vi.fn();
      expect(() => new CartIQ({ [name]: value, fetch })).toThrow(RangeError);
      expect(() => new CartIQ({ [name]: value, fetch })).toThrow(name);
      expect(fetch).not.toHaveBeenCalled();
    });
  }

  it.each([0.5, 1.5])("rejects fractional client maxRetries: %s", (maxRetries) => {
    expect(() => client({ maxRetries })).toThrow(RangeError);
    expect(() => client({ maxRetries })).toThrow("maxRetries");
  });

  for (const name of ["maxRetries", "timeoutMs"] as const) {
    it.each(invalidNumbers)(`rejects per-call ${name}: %s before fetch`, async (value) => {
      const { cartiq, calls } = client();
      await expect(cartiq.request("describe", undefined, { [name]: value })).rejects.toThrow(
        RangeError,
      );
      await expect(cartiq.request("describe", undefined, { [name]: value })).rejects.toThrow(name);
      expect(calls).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  }

  it.each([0.5, 1.5])("rejects fractional per-call maxRetries: %s", async (maxRetries) => {
    const { cartiq, calls } = client();
    await expect(cartiq.request("describe", undefined, { maxRetries })).rejects.toThrow(RangeError);
    await expect(cartiq.request("describe", undefined, { maxRetries })).rejects.toThrow(
      "maxRetries",
    );
    expect(calls).toHaveLength(0);
  });

  it("accepts zero for all client options and per-call overrides", async () => {
    const { cartiq, calls } = client({ maxRetries: 0, maxRetryDelayMs: 0, timeoutMs: 0 });
    await expect(cartiq.request("describe")).resolves.toEqual({});
    await expect(
      cartiq.request("describe", undefined, { maxRetries: 0, timeoutMs: 0 }),
    ).resolves.toEqual({});
    expect(calls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("zero per-call retries disables the client retry budget", async () => {
    const { cartiq, calls } = client({ maxRetries: 2 }, refusal("draining", 503));
    await expect(cartiq.request("describe", undefined, { maxRetries: 0 })).rejects.toBeInstanceOf(
      CartIQError,
    );
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("zero maxRetryDelayMs retries without a backoff wait", async () => {
    const { cartiq, calls } = client(
      { maxRetryDelayMs: 0 },
      refusal("draining", 503),
      json({ ok: true }),
    );
    const pending = cartiq.describe();
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("zero timeout disables the client or per-call timer", async () => {
    for (const perCall of [false, true]) {
      const { cartiq } = client({ timeoutMs: perCall ? 5 : 0 }, async () => {
        expect(vi.getTimerCount()).toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return json({ ok: true });
      });
      const pending = cartiq.request("describe", undefined, perCall ? { timeoutMs: 0 } : {});
      await vi.advanceTimersByTimeAsync(10);
      await expect(pending).resolves.toEqual({ ok: true });
    }
  });
});

describe("retries", () => {
  it.each(["jurisdiction_not_ready", "draining", "unavailable", "internal", "timeout"])(
    "retries %s (backoff) and then succeeds",
    async (code) => {
      const status = code === "internal" ? 500 : code === "timeout" ? 504 : 503;
      const { cartiq, calls } = client({}, refusal(code, status), json({ ok: true }));
      await expect(settle(cartiq.describe())).resolves.toEqual({ ok: true });
      expect(calls).toHaveLength(2);
    },
  );

  it("gives up after maxRetries and throws the last error", async () => {
    const { cartiq, calls } = client({ maxRetries: 2 }, refusal("jurisdiction_not_ready", 503));
    const e = (await settle(cartiq.describe())) as CartIQError;
    expect(e).toBeInstanceOf(CartIQError);
    expect(e.code).toBe("jurisdiction_not_ready");
    expect(e.retry).toBe("backoff");
    expect(calls).toHaveLength(3);
  });

  it("maxRetries: 0 disables retries", async () => {
    const { cartiq, calls } = client({ maxRetries: 0 }, refusal("draining", 503));
    await settle(cartiq.describe());
    expect(calls).toHaveLength(1);
  });

  it("a per-call maxRetries overrides the client's", async () => {
    const { cartiq, calls } = client({ maxRetries: 5 }, refusal("draining", 503));
    await settle(cartiq.describe({ maxRetries: 1 }));
    expect(calls).toHaveLength(2);
  });

  it("backs off exponentially between tries", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(1);
    const { cartiq, calls } = client({ maxRetries: 3 }, refusal("draining", 503));
    const pending = cartiq.describe().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(4);
    await pending;
    random.mockRestore();
  });

  it("backs off instead of retrying immediately for a negative retry-after", async () => {
    const { cartiq, calls } = client(
      {},
      refusal("rate_limited", 429, { "retry-after": "-1" }),
      json({ ok: true }),
    );
    const pending = cartiq.describe();
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
    await expect(settle(pending)).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("honours retry-after for after_header refusals", async () => {
    const { cartiq, calls } = client(
      {},
      refusal("rate_limited", 429, { "retry-after": "3" }),
      json({ ok: true }),
    );
    const pending = cartiq.describe();
    await vi.advanceTimersByTimeAsync(2999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await expect(pending).resolves.toEqual({ ok: true });
  });

  it("does not sleep past maxRetryDelayMs: throws with retryAfter instead", async () => {
    const { cartiq, calls } = client(
      { maxRetryDelayMs: 10_000 },
      refusal("app_budget_exhausted", 429, { "retry-after": "3600" }),
    );
    const e = (await settle(cartiq.describe())) as CartIQError;
    expect(e.code).toBe("app_budget_exhausted");
    expect(e.retry).toBe("after_header");
    expect(e.retryAfter).toBe(3600);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["quota_exhausted", 429],
    ["invalid_key", 401],
    ["capability_unavailable", 503],
  ] as const)("never retries %s", async (code, status) => {
    const { cartiq, calls } = client(
      { maxRetries: 5 },
      refusal(code, status, { "retry-after": "1" }),
    );
    const e = (await settle(cartiq.describe())) as CartIQError;
    expect(e.code).toBe(code);
    expect(calls).toHaveLength(1);
  });

  it("retries connection errors", async () => {
    const { cartiq, calls } = client({}, new TypeError("fetch failed"), json({ ok: true }));
    await expect(settle(cartiq.describe())).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("an abort during the backoff wait stops retrying", async () => {
    const controller = new AbortController();
    const { cartiq, calls } = client({}, refusal("draining", 503));
    const pending = cartiq.describe({ signal: controller.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error("cancelled"));
    const e = await pending;
    expect((e as Error).message).toBe("cancelled");
    expect(calls).toHaveLength(1);
  });
});
