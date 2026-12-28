import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseRetryAfter } from "../src/errors.js";
import { CartIQError, ERROR_CODES } from "../src/index.js";
import { client, json, refusal } from "./helpers.js";

const spec = JSON.parse(readFileSync(new URL("../spec/openapi.json", import.meta.url), "utf8"));

describe("error mapping", () => {
  it("ERROR_CODES matches the spec's closed code set, statuses and retry hints", () => {
    const fromSpec = Object.fromEntries(
      (
        spec.components.schemas.Error.properties.code.oneOf as {
          const: string;
          "x-status": number;
          "x-retry": string;
        }[]
      ).map((c) => [c.const, { status: c["x-status"], retry: c["x-retry"] }]),
    );
    expect(ERROR_CODES).toEqual(fromSpec);
  });

  it.each(
    Object.entries(ERROR_CODES).filter(
      ([, v]) => v.retry === "never" || v.retry === "after_publication",
    ),
  )("maps %s to a CartIQError without retrying", async (code, { status, retry }) => {
    const { cartiq, calls } = client(
      { maxRetries: 3 },
      refusal(code, status, { "x-request-id": "rid-9" }),
    );
    const err = await cartiq.search({ q: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CartIQError);
    const e = err as CartIQError;
    expect(e.code).toBe(code);
    expect(e.status).toBe(status);
    expect(e.retry).toBe(retry);
    expect(e.requestId).toBe("rid-9");
    expect(e.message).toBe(`refused: ${code}`);
    expect(e.retryable).toBe(false);
    expect(e.name).toBe("CartIQError");
    expect(calls).toHaveLength(1);
  });

  it("keeps an unknown code and derives the hint from the status", async () => {
    const { cartiq } = client({ maxRetries: 0 }, refusal("brand_new_code", 409));
    const e = (await cartiq.describe().catch((x: unknown) => x)) as CartIQError;
    expect(e.code).toBe("brand_new_code");
    expect(e.status).toBe(409);
    expect(e.retry).toBe("never");
  });

  it("maps a non-JSON error body to unexpected_response", async () => {
    const { cartiq } = client(
      { maxRetries: 0 },
      new Response("<html>bad gateway</html>", { status: 502 }),
    );
    const e = (await cartiq.describe().catch((x: unknown) => x)) as CartIQError;
    expect(e.code).toBe("unexpected_response");
    expect(e.status).toBe(502);
    expect(e.retry).toBe("backoff");
    expect(e.body).toBe("<html>bad gateway</html>");
  });

  it("maps a 200 with a non-JSON body to unexpected_response", async () => {
    const { cartiq } = client({}, new Response("not json", { status: 200 }));
    const e = (await cartiq.describe().catch((x: unknown) => x)) as CartIQError;
    expect(e.code).toBe("unexpected_response");
    expect(e.retry).toBe("never");
  });

  it("maps a network failure to connection_error", async () => {
    const { cartiq } = client({ maxRetries: 0 }, new TypeError("fetch failed"));
    const e = (await cartiq.describe().catch((x: unknown) => x)) as CartIQError;
    expect(e.code).toBe("connection_error");
    expect(e.status).toBe(0);
    expect(e.cause).toBeInstanceOf(TypeError);
  });

  it("maps a timeout to client_timeout", async () => {
    const hang = (_: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const { CartIQ } = await import("../src/index.js");
    const cartiq = new CartIQ({ fetch: hang as typeof fetch, timeoutMs: 10, maxRetries: 0 });
    const e = (await cartiq.describe().catch((x: unknown) => x)) as CartIQError;
    expect(e.code).toBe("client_timeout");
  });

  it("rethrows the caller's abort reason", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    const { cartiq } = client({}, json({}));
    await expect(cartiq.describe({ signal: controller.signal })).rejects.toThrow("stop");
  });

  it("parses retry-after as seconds or an HTTP date", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("")).toBeUndefined();
    expect(parseRetryAfter("7")).toBe(7);
    expect(parseRetryAfter("120")).toBe(120);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter("0.5")).toBe(0.5);
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:30 GMT", now)).toBe(30);
    expect(parseRetryAfter("Wed, 31 Dec 2025 23:59:30 GMT", now)).toBe(0);
  });

  it.each([
    "-1",
    "+1",
    "2026-12-24",
    "soon",
    "Fri, 30 Feb 2026 00:00:00 GMT",
    "Fri, 01 Jan 2026 00:00:30 GMT",
  ])("ignores malformed retry-after values: %s", (value) => {
    expect(parseRetryAfter(value)).toBeUndefined();
  });
});
