import { ProviderError, type ProviderErrorCode } from "../errors.js";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface HttpErrorContext {
  readonly provider: string;
  readonly url: string;
  readonly status: number;
  readonly headers: Headers;
  readonly bodyText: string;
  readonly data: unknown;
  readonly retryAfterMs?: number;
  readonly redact: (text: string) => string;
}

export interface HttpRequestOptions {
  readonly provider: string;
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetch?: FetchLike;
  readonly redactSecrets?: readonly string[];
  readonly mapHttpError?: (context: HttpErrorContext) => ProviderError | undefined;
}

export interface HttpJsonResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly data: unknown;
}

export interface HttpStreamResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array>;
  /**
   * Releases the caller AbortSignal listener attached to the underlying fetch
   * controller, and optionally aborts the underlying fetch request on early exit.
   */
  readonly dispose?: (abortUnderlying?: boolean) => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ERROR_PREVIEW_LENGTH = 400;

export function redactCredentials(text: string, secrets: readonly string[] = []): string {
  let sanitized = text;

  for (const secret of secrets) {
    if (secret.length > 0) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }

  sanitized = sanitized
    .replace(/\bBearer\s+[A-Za-z0-9._\-~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\bgsk_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(
      /\b(x-api-key|api[-_]?key|authorization)\s*([:=])\s*["']?[A-Za-z0-9._\-~+/]{8,}["']?/gi,
      "$1$2[REDACTED]",
    )
    .replace(/([?&](?:api_?key|key|token|access_token)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]@");

  return sanitized;
}

export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number = Date.now(),
): number | undefined {
  if (!headerValue) {
    return undefined;
  }

  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
    return undefined;
  }

  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    return Math.max(0, parsedDateMs - nowMs);
  }

  return undefined;
}

export function extractJsonErrorMessage(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) {
    return undefined;
  }

  const record = data as Record<string, unknown>;

  if (typeof record.error === "string" && record.error.trim().length > 0) {
    return record.error.trim();
  }

  if (typeof record.error === "object" && record.error !== null) {
    const nested = record.error as Record<string, unknown>;
    if (typeof nested.message === "string" && nested.message.trim().length > 0) {
      return nested.message.trim();
    }
  }

  if (typeof record.message === "string" && record.message.trim().length > 0) {
    return record.message.trim();
  }

  return undefined;
}

export function truncatePreview(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_ERROR_PREVIEW_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_ERROR_PREVIEW_LENGTH)}...`;
}

function defaultStatusClassification(status: number): {
  readonly code: ProviderErrorCode;
  readonly retryable: boolean;
} {
  if (status === 401 || status === 403) {
    return { code: "authentication", retryable: false };
  }
  if (status === 404) {
    return { code: "model_not_found", retryable: false };
  }
  if (status === 408) {
    return { code: "timeout", retryable: true };
  }
  if (status === 413) {
    return { code: "context_length", retryable: false };
  }
  if (status === 429) {
    return { code: "rate_limit", retryable: true };
  }
  if (status === 400 || status === 422) {
    return { code: "invalid_request", retryable: false };
  }
  if (status >= 500 && status <= 599) {
    return { code: "server_error", retryable: true };
  }
  return { code: "unknown", retryable: false };
}

export function normalizeHttpError(context: HttpErrorContext): ProviderError {
  const { code, retryable } = defaultStatusClassification(context.status);
  const rawDetail =
    extractJsonErrorMessage(context.data) ??
    (context.bodyText.trim().length > 0 ? truncatePreview(context.bodyText) : undefined);

  const sanitizedDetail = rawDetail ? context.redact(rawDetail) : undefined;
  const message = sanitizedDetail
    ? `${context.provider} HTTP ${context.status}: ${sanitizedDetail}`
    : `${context.provider} request failed with HTTP ${context.status}`;

  return new ProviderError(message, {
    provider: context.provider,
    code,
    retryable,
    statusCode: context.status,
    ...(context.retryAfterMs !== undefined ? { retryAfterMs: context.retryAfterMs } : {}),
  });
}

function tryParseJson(text: string):
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly error: unknown;
    } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

export function sanitizeErrorCause(error: unknown, redact: (text: string) => string): unknown {
  if (error instanceof Error) {
    const sanitizedMessage = redact(error.message);
    if (sanitizedMessage === error.message) {
      return error;
    }
    const clone = new Error(sanitizedMessage);
    clone.name = error.name;
    return clone;
  }

  if (typeof error === "string") {
    return redact(error);
  }

  return error;
}

const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

function extractErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }

  const record = error as { readonly code?: unknown; readonly cause?: unknown };
  if (typeof record.code === "string" && record.code.trim().length > 0) {
    return record.code.trim();
  }

  if (record.cause !== undefined && record.cause !== error) {
    return extractErrorCode(record.cause);
  }

  return undefined;
}

function classifyNetworkFailure(
  provider: string,
  error: unknown,
  redact: (text: string) => string,
  phase: "request" | "response",
): ProviderError {
  const errCode = extractErrorCode(error);
  const rawMessage = error instanceof Error ? redact(error.message) : redact(String(error));

  if (errCode !== undefined && TIMEOUT_ERROR_CODES.has(errCode)) {
    return new ProviderError(`${provider} connection timed out (${errCode}): ${rawMessage}`, {
      provider,
      code: "timeout",
      retryable: true,
      cause: sanitizeErrorCause(error, redact),
    });
  }

  let detail = rawMessage;
  if (errCode === "ENOTFOUND" || errCode === "EAI_AGAIN") {
    detail = `DNS resolution failed (${errCode}): ${rawMessage}`;
  } else if (errCode === "ECONNREFUSED") {
    detail = `Connection refused (${errCode}): ${rawMessage}`;
  } else if (errCode === "ECONNRESET") {
    detail = `Connection reset by peer (${errCode}): ${rawMessage}`;
  } else if (errCode !== undefined && !rawMessage.includes(errCode)) {
    detail = `${rawMessage} (${errCode})`;
  }

  const prefix =
    phase === "response"
      ? `${provider} failed while reading response body`
      : `${provider} network request failed`;

  return new ProviderError(`${prefix}: ${detail}`, {
    provider,
    code: "network",
    retryable: true,
    cause: sanitizeErrorCause(error, redact),
  });
}

export async function requestJson(options: HttpRequestOptions): Promise<HttpJsonResponse> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const redact = (text: string) => redactCredentials(text, options.redactSecrets);

  if (options.signal?.aborted) {
    throw new ProviderError(`${options.provider} request was aborted`, {
      provider: options.provider,
      code: "aborted",
      retryable: false,
      ...(options.signal.reason !== undefined
        ? { cause: sanitizeErrorCause(options.signal.reason, redact) }
        : {}),
    });
  }

  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort(options.signal?.reason);
  };

  options.signal?.addEventListener("abort", onCallerAbort, { once: true });

  const timeoutHandle =
    timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : undefined;

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...options.headers,
  };

  const init: RequestInit = {
    method: options.method,
    headers,
    signal: controller.signal,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  };

  let response: Response;
  let bodyText: string;
  try {
    try {
      response = await fetchImpl(options.url, init);
    } catch (error: unknown) {
      if (options.signal?.aborted) {
        throw new ProviderError(`${options.provider} request was aborted`, {
          provider: options.provider,
          code: "aborted",
          retryable: false,
          cause: sanitizeErrorCause(options.signal.reason ?? error, redact),
        });
      }

      if (timedOut) {
        throw new ProviderError(`${options.provider} request timed out after ${timeoutMs}ms`, {
          provider: options.provider,
          code: "timeout",
          retryable: true,
          cause: sanitizeErrorCause(error, redact),
        });
      }

      throw classifyNetworkFailure(options.provider, error, redact, "request");
    }

    try {
      bodyText = await response.text();
    } catch (error: unknown) {
      if (options.signal?.aborted) {
        throw new ProviderError(`${options.provider} request was aborted while reading response`, {
          provider: options.provider,
          code: "aborted",
          retryable: false,
          cause: sanitizeErrorCause(options.signal.reason ?? error, redact),
        });
      }

      if (timedOut) {
        throw new ProviderError(`${options.provider} request timed out after ${timeoutMs}ms`, {
          provider: options.provider,
          code: "timeout",
          retryable: true,
          cause: sanitizeErrorCause(error, redact),
        });
      }

      throw classifyNetworkFailure(options.provider, error, redact, "response");
    }
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    options.signal?.removeEventListener("abort", onCallerAbort);
  }

  const parsed = bodyText.trim().length > 0 ? tryParseJson(bodyText) : undefined;

  if (!response.ok) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
    const errorContext: HttpErrorContext = {
      provider: options.provider,
      url: redact(options.url),
      status: response.status,
      headers: response.headers,
      bodyText,
      data: parsed?.ok ? parsed.value : undefined,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      redact,
    };

    const mapped = options.mapHttpError?.(errorContext);
    throw mapped ?? normalizeHttpError(errorContext);
  }

  if (!parsed) {
    throw new ProviderError(`${options.provider} returned an empty response body`, {
      provider: options.provider,
      code: "invalid_response",
      retryable: false,
      statusCode: response.status,
    });
  }

  if (!parsed.ok) {
    const preview = redact(truncatePreview(bodyText));
    throw new ProviderError(`${options.provider} returned malformed JSON response: ${preview}`, {
      provider: options.provider,
      code: "invalid_response",
      retryable: false,
      statusCode: response.status,
      cause: sanitizeErrorCause(parsed.error, redact),
    });
  }

  return {
    status: response.status,
    headers: response.headers,
    data: parsed.value,
  };
}

export async function requestStream(options: HttpRequestOptions): Promise<HttpStreamResponse> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const redact = (text: string) => redactCredentials(text, options.redactSecrets);

  if (options.signal?.aborted) {
    throw new ProviderError(`${options.provider} request was aborted`, {
      provider: options.provider,
      code: "aborted",
      retryable: false,
      ...(options.signal.reason !== undefined
        ? { cause: sanitizeErrorCause(options.signal.reason, redact) }
        : {}),
    });
  }

  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort(options.signal?.reason);
  };

  options.signal?.addEventListener("abort", onCallerAbort, { once: true });

  const timeoutHandle =
    timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : undefined;

  const headers: Record<string, string> = {
    Accept: options.headers?.Accept ?? "text/event-stream, application/x-ndjson, application/json",
    ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...options.headers,
  };

  const init: RequestInit = {
    method: options.method,
    headers,
    signal: controller.signal,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  };

  let streamHandedOff = false;
  let disposed = false;

  const dispose = (abortUnderlying = false): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    options.signal?.removeEventListener("abort", onCallerAbort);
    if (abortUnderlying && !controller.signal.aborted) {
      controller.abort(options.signal?.reason ?? new Error("Stream closed."));
    }
  };

  try {
    let response: Response;
    try {
      response = await fetchImpl(options.url, init);
    } catch (error: unknown) {
      if (options.signal?.aborted) {
        throw new ProviderError(`${options.provider} request was aborted`, {
          provider: options.provider,
          code: "aborted",
          retryable: false,
          cause: sanitizeErrorCause(options.signal.reason ?? error, redact),
        });
      }

      if (timedOut) {
        throw new ProviderError(`${options.provider} request timed out after ${timeoutMs}ms`, {
          provider: options.provider,
          code: "timeout",
          retryable: true,
          cause: sanitizeErrorCause(error, redact),
        });
      }

      throw classifyNetworkFailure(options.provider, error, redact, "request");
    }

    if (!response.ok) {
      let bodyText: string;
      try {
        bodyText = await response.text();
      } catch (error: unknown) {
        if (options.signal?.aborted) {
          throw new ProviderError(
            `${options.provider} request was aborted while reading error response`,
            {
              provider: options.provider,
              code: "aborted",
              retryable: false,
              cause: sanitizeErrorCause(options.signal.reason ?? error, redact),
            },
          );
        }

        if (timedOut) {
          throw new ProviderError(`${options.provider} request timed out after ${timeoutMs}ms`, {
            provider: options.provider,
            code: "timeout",
            retryable: true,
            cause: sanitizeErrorCause(error, redact),
          });
        }

        throw classifyNetworkFailure(options.provider, error, redact, "response");
      }

      const parsed = bodyText.trim().length > 0 ? tryParseJson(bodyText) : undefined;
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      const errorContext: HttpErrorContext = {
        provider: options.provider,
        url: redact(options.url),
        status: response.status,
        headers: response.headers,
        bodyText,
        data: parsed?.ok ? parsed.value : undefined,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        redact,
      };

      const mapped = options.mapHttpError?.(errorContext);
      throw mapped ?? normalizeHttpError(errorContext);
    }

    if (response.body === null) {
      throw new ProviderError(
        `${options.provider} returned a streaming response with an empty body`,
        {
          provider: options.provider,
          code: "invalid_response",
          retryable: false,
          statusCode: response.status,
        },
      );
    }

    streamHandedOff = true;
    return {
      status: response.status,
      headers: response.headers,
      body: response.body,
      dispose,
    };
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    if (!streamHandedOff) {
      dispose(false);
    }
  }
}
