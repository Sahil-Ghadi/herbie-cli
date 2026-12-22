import { describe, expect, expectTypeOf, it } from "vitest";
import {
  ProviderError,
  type ProviderErrorCode,
  type ProviderErrorOptions,
} from "../../src/providers/errors.js";

function classifyErrorCode(code: ProviderErrorCode): string {
  switch (code) {
    case "authentication":
    case "rate_limit":
    case "network":
    case "timeout":
    case "invalid_request":
    case "model_not_found":
    case "context_length":
    case "unsupported_feature":
    case "server_error":
    case "invalid_response":
    case "aborted":
    case "unknown":
      return code;
    default: {
      const exhaustive: never = code;
      return exhaustive;
    }
  }
}

describe("ProviderError", () => {
  it("inherits from Error and sets name, message, stack, and details", () => {
    const error = new ProviderError("Invalid API credentials", {
      provider: "anthropic",
      code: "authentication",
      retryable: false,
      statusCode: 401,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.name).toBe("ProviderError");
    expect(error.message).toBe("Invalid API credentials");
    expect(error.stack).toBeDefined();
    expect(error.details).toEqual({
      provider: "anthropic",
      code: "authentication",
      retryable: false,
      statusCode: 401,
    });
  });

  it("supports all ProviderErrorCode variants and provider identification", () => {
    const allCodes: readonly ProviderErrorCode[] = [
      "authentication",
      "rate_limit",
      "network",
      "timeout",
      "invalid_request",
      "model_not_found",
      "context_length",
      "unsupported_feature",
      "server_error",
      "invalid_response",
      "aborted",
      "unknown",
    ];

    const errors = allCodes.map(
      (code) =>
        new ProviderError(`Failure: ${code}`, {
          provider: "mock-provider",
          code,
          retryable: code === "rate_limit" || code === "network" || code === "timeout",
        }),
    );

    expect(errors.map((err) => classifyErrorCode(err.details.code))).toEqual(allCodes);
    expect(errors.every((err) => err.details.provider === "mock-provider")).toBe(true);
  });

  it("distinguishes retryable and non-retryable errors with optional HTTP status and retry-after metadata", () => {
    const rateLimitError = new ProviderError("Rate limit exceeded", {
      provider: "openai",
      code: "rate_limit",
      retryable: true,
      statusCode: 429,
      retryAfterMs: 30_000,
    });

    const networkError = new ProviderError("Connection reset", {
      provider: "google",
      code: "network",
      retryable: true,
    });

    const contextError = new ProviderError("Prompt exceeds context window", {
      provider: "openai",
      code: "context_length",
      retryable: false,
      statusCode: 400,
    });

    expect(rateLimitError.details.retryable).toBe(true);
    expect(rateLimitError.details.statusCode).toBe(429);
    expect(rateLimitError.details.retryAfterMs).toBe(30_000);

    expect(networkError.details.retryable).toBe(true);
    expect(networkError.details.statusCode).toBeUndefined();
    expect(networkError.details.retryAfterMs).toBeUndefined();
    expect("statusCode" in networkError.details).toBe(false);
    expect("retryAfterMs" in networkError.details).toBe(false);

    expect(contextError.details.retryable).toBe(false);
    expect(contextError.details.statusCode).toBe(400);
    expect(contextError.details.retryAfterMs).toBeUndefined();
  });

  it("preserves original error cause on both Error.cause and details.cause", () => {
    const underlyingError = new TypeError("fetch failed: ECONNREFUSED");
    const wrappedError = new ProviderError("Network request failed", {
      provider: "mock",
      code: "network",
      retryable: true,
      cause: underlyingError,
    });

    expect(wrappedError.cause).toBe(underlyingError);
    expect(wrappedError.details.cause).toBe(underlyingError);

    const nonErrorCause = { code: "E_SOCKET_CLOSED", socketId: 7 };
    const wrappedUnknownCause = new ProviderError("Socket closed", {
      provider: "mock",
      code: "network",
      retryable: true,
      cause: nonErrorCause,
    });

    expect(wrappedUnknownCause.cause).toBe(nonErrorCause);
    expect(wrappedUnknownCause.details.cause).toBe(nonErrorCause);

    const withoutCause = new ProviderError("No underlying cause", {
      provider: "mock",
      code: "unknown",
      retryable: false,
    });
    expect(withoutCause.cause).toBeUndefined();
  });

  it("enforces compile-time immutability and strict optional properties on ProviderErrorOptions", () => {
    expectTypeOf<ProviderError["details"]>().toEqualTypeOf<ProviderErrorOptions>();

    const compileTimeChecks = (err: ProviderError) => {
      // @ts-expect-error details reference is readonly
      err.details = {
        provider: "x",
        code: "unknown",
        retryable: false,
      };
      // @ts-expect-error details.code is readonly
      err.details.code = "network";
      // @ts-expect-error details.retryable is readonly
      err.details.retryable = true;

      // @ts-expect-error unsupported ProviderErrorCode
      const badCode: ProviderErrorCode = "billing_error";

      // @ts-expect-error exactOptionalPropertyTypes disallows explicit undefined for statusCode
      const explicitUndefinedStatus: ProviderErrorOptions = {
        provider: "mock",
        code: "server_error",
        retryable: true,
        statusCode: undefined,
      };

      // @ts-expect-error exactOptionalPropertyTypes disallows explicit undefined for retryAfterMs
      const explicitUndefinedRetryAfter: ProviderErrorOptions = {
        provider: "mock",
        code: "rate_limit",
        retryable: true,
        retryAfterMs: undefined,
      };

      return [badCode, explicitUndefinedStatus, explicitUndefinedRetryAfter];
    };

    expect(typeof compileTimeChecks).toBe("function");
  });
});
