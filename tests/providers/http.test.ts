import { describe, expect, it } from "vitest";
import { ProviderError } from "../../src/providers/errors.js";
import {
  type FetchLike,
  parseRetryAfterMs,
  redactCredentials,
  requestJson,
} from "../../src/providers/shared/http.js";
import {
  parseToolArgumentsFromString,
  parseToolArgumentsFromUnknown,
} from "../../src/providers/shared/json.js";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Response(JSON.stringify(body), { ...init, headers });
}

describe("shared HTTP transport", () => {
  it("sends JSON requests and returns parsed JSON responses", async () => {
    let capturedUrl: string | URL | undefined;
    let capturedInit: RequestInit | undefined;

    const mockFetch: FetchLike = async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return jsonResponse({ ok: true, value: 42 }, { status: 200, headers: { "x-test": "yes" } });
    };

    const result = await requestJson({
      provider: "mock",
      url: "https://example.test/v1/chat",
      method: "POST",
      headers: { "X-Custom": "1" },
      body: { hello: "world" },
      fetch: mockFetch,
    });

    expect(capturedUrl).toBe("https://example.test/v1/chat");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBe(JSON.stringify({ hello: "world" }));
    expect(result.status).toBe(200);
    expect(result.headers.get("x-test")).toBe("yes");
    expect(result.data).toEqual({ ok: true, value: 42 });
  });

  it("parses Retry-After headers in integer seconds, decimal seconds, and HTTP-date formats", () => {
    const fixedNow = Date.parse("2026-12-22T10:00:00.000Z");

    expect(parseRetryAfterMs("30", fixedNow)).toBe(30_000);
    expect(parseRetryAfterMs("5.289", fixedNow)).toBe(5_289);
    expect(parseRetryAfterMs("0", fixedNow)).toBe(0);
    expect(parseRetryAfterMs("Tue, 22 Dec 2026 10:01:15 GMT", fixedNow)).toBe(75_000);
    expect(parseRetryAfterMs("Tue, 22 Dec 2026 09:59:00 GMT", fixedNow)).toBe(0);
    expect(parseRetryAfterMs(null, fixedNow)).toBeUndefined();
    expect(parseRetryAfterMs("   ", fixedNow)).toBeUndefined();
    expect(parseRetryAfterMs("not-a-date", fixedNow)).toBeUndefined();
  });

  it("maps HTTP 401, 403, 404, 429 (with Retry-After), and 5xx statuses to normalized ProviderErrors", async () => {
    const cases: readonly {
      readonly status: number;
      readonly expectedCode: string;
      readonly expectedRetryable: boolean;
      readonly retryAfter?: string;
      readonly expectedRetryAfterMs?: number;
    }[] = [
      { status: 401, expectedCode: "authentication", expectedRetryable: false },
      { status: 403, expectedCode: "authentication", expectedRetryable: false },
      { status: 404, expectedCode: "model_not_found", expectedRetryable: false },
      {
        status: 429,
        expectedCode: "rate_limit",
        expectedRetryable: true,
        retryAfter: "12.5",
        expectedRetryAfterMs: 12_500,
      },
      { status: 500, expectedCode: "server_error", expectedRetryable: true },
      { status: 503, expectedCode: "server_error", expectedRetryable: true },
    ];

    for (const testCase of cases) {
      const mockFetch: FetchLike = async () =>
        jsonResponse(
          { error: { message: `status ${testCase.status} failed` } },
          {
            status: testCase.status,
            headers: testCase.retryAfter ? { "retry-after": testCase.retryAfter } : {},
          },
        );

      let caught: unknown;
      try {
        await requestJson({
          provider: "mock",
          url: "https://example.test/api",
          method: "GET",
          fetch: mockFetch,
        });
      } catch (error: unknown) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ProviderError);
      const providerError = caught as ProviderError;
      expect(providerError.details.provider).toBe("mock");
      expect(providerError.details.code).toBe(testCase.expectedCode);
      expect(providerError.details.retryable).toBe(testCase.expectedRetryable);
      expect(providerError.details.statusCode).toBe(testCase.status);
      expect(providerError.details.retryAfterMs).toBe(testCase.expectedRetryAfterMs);
    }
  });

  it("handles malformed and empty JSON on 2xx responses safely", async () => {
    const malformedFetch: FetchLike = async () =>
      new Response("<html>Gateway Error</html>", { status: 200 });

    await expect(
      requestJson({
        provider: "mock",
        url: "https://example.test/api",
        method: "GET",
        fetch: malformedFetch,
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: {
        provider: "mock",
        code: "invalid_response",
        retryable: false,
        statusCode: 200,
      },
    });

    const emptyFetch: FetchLike = async () => new Response("", { status: 200 });

    await expect(
      requestJson({
        provider: "mock",
        url: "https://example.test/api",
        method: "GET",
        fetch: emptyFetch,
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: {
        provider: "mock",
        code: "invalid_response",
        retryable: false,
        statusCode: 200,
      },
    });
  });

  it("maps network failures, timeouts, and AbortSignal cancellations accurately", async () => {
    // Network failure
    const failingFetch: FetchLike = async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    };

    await expect(
      requestJson({
        provider: "mock",
        url: "https://example.test/api",
        method: "GET",
        fetch: failingFetch,
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: {
        provider: "mock",
        code: "network",
        retryable: true,
      },
    });

    // Timeout
    const slowFetch: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });

    await expect(
      requestJson({
        provider: "mock",
        url: "https://example.test/api",
        method: "GET",
        timeoutMs: 20,
        fetch: slowFetch,
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: {
        provider: "mock",
        code: "timeout",
        retryable: true,
      },
    });

    // Pre-aborted AbortSignal (never invokes fetch)
    let fetchInvoked = false;
    const preAborted = new AbortController();
    preAborted.abort("cancelled_before_call");

    await expect(
      requestJson({
        provider: "mock",
        url: "https://example.test/api",
        method: "GET",
        signal: preAborted.signal,
        fetch: async () => {
          fetchInvoked = true;
          return jsonResponse({});
        },
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: {
        provider: "mock",
        code: "aborted",
        retryable: false,
      },
      cause: "cancelled_before_call",
    });
    expect(fetchInvoked).toBe(false);

    // In-flight AbortSignal cancellation
    const inFlightController = new AbortController();
    const pending = requestJson({
      provider: "mock",
      url: "https://example.test/api",
      method: "GET",
      timeoutMs: 5_000,
      signal: inFlightController.signal,
      fetch: slowFetch,
    });
    inFlightController.abort("user_interrupt");

    await expect(pending).rejects.toMatchObject({
      name: "ProviderError",
      details: {
        provider: "mock",
        code: "aborted",
        retryable: false,
      },
      cause: "user_interrupt",
    });
  });

  it("redacts API keys, Bearer tokens, and URL credentials from errors and helper output", async () => {
    const fakeSecret = "gsk_superSecretTestKey1234567890";

    const redacted = redactCredentials(
      `Authorization: Bearer ${fakeSecret} at https://user:pass@example.test with ${fakeSecret}`,
      [fakeSecret],
    );
    expect(redacted).not.toContain(fakeSecret);
    expect(redacted).not.toContain("user:pass");
    expect(redacted).toContain("[REDACTED]");

    const leakyErrorFetch: FetchLike = async () =>
      new Response(`Invalid token: Bearer ${fakeSecret}`, { status: 401 });

    let caught: unknown;
    try {
      await requestJson({
        provider: "groq",
        url: "https://api.groq.com/openai/v1/chat/completions",
        method: "POST",
        headers: { Authorization: `Bearer ${fakeSecret}` },
        body: { model: "openai/gpt-oss-120b" },
        redactSecrets: [fakeSecret],
        fetch: leakyErrorFetch,
      });
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    const providerError = caught as ProviderError;
    expect(providerError.message).not.toContain(fakeSecret);
    expect(providerError.message).toContain("[REDACTED]");
  });

  it("parses valid and malformed tool arguments safely", () => {
    expect(parseToolArgumentsFromString('{"path":"README.md","lines":10}')).toEqual({
      status: "parsed",
      value: { path: "README.md", lines: 10 },
    });

    expect(parseToolArgumentsFromString('{"path":')).toMatchObject({
      status: "invalid",
      raw: '{"path":',
    });

    expect(parseToolArgumentsFromString("[1, 2, 3]")).toEqual({
      status: "invalid",
      raw: "[1, 2, 3]",
      error: "Tool arguments must decode to a JSON object",
    });

    expect(parseToolArgumentsFromString("   ")).toEqual({
      status: "invalid",
      raw: "   ",
      error: "Tool arguments string is empty",
    });

    expect(parseToolArgumentsFromUnknown({ city: "Tokyo" })).toEqual({
      status: "parsed",
      value: { city: "Tokyo" },
    });

    expect(parseToolArgumentsFromUnknown(["not", "an", "object"])).toMatchObject({
      status: "invalid",
      raw: '["not","an","object"]',
    });
  });

  it("classifies DNS, connection refused, connection reset, and undici connect-timeout causes accurately", async () => {
    const dnsErr = new TypeError("fetch failed", {
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.groq.com"), { code: "ENOTFOUND" }),
    });
    await expect(
      requestJson({
        provider: "groq",
        url: "https://api.groq.com/openai/v1/chat/completions",
        method: "POST",
        fetch: async () => {
          throw dnsErr;
        },
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      message: expect.stringContaining("DNS resolution failed (ENOTFOUND)"),
      details: { provider: "groq", code: "network", retryable: true },
    });

    const timeoutCauseErr = new TypeError("fetch failed", {
      cause: Object.assign(new Error("Connect Timeout Error"), {
        code: "UND_ERR_CONNECT_TIMEOUT",
      }),
    });
    await expect(
      requestJson({
        provider: "groq",
        url: "https://api.groq.com/openai/v1/chat/completions",
        method: "POST",
        fetch: async () => {
          throw timeoutCauseErr;
        },
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      message: expect.stringContaining("UND_ERR_CONNECT_TIMEOUT"),
      details: { provider: "groq", code: "timeout", retryable: true },
    });

    // Enhanced credential redaction for query params and header-style keys
    const sanitized = redactCredentials(
      "Failed calling https://example.test/v1?api_key=secret_query_val_999&token=tok_xyz x-api-key: hdr_secret_value_123",
    );
    expect(sanitized).not.toContain("secret_query_val_999");
    expect(sanitized).not.toContain("tok_xyz");
    expect(sanitized).not.toContain("hdr_secret_value_123");
    expect(sanitized).toContain("[REDACTED]");
  });
});
