import { ProviderError } from "../errors.js";
import { redactCredentials, sanitizeErrorCause } from "./http.js";

export const DEFAULT_MAX_STREAM_EVENT_BYTES = 1_048_576;

export interface StreamReadOptions {
  readonly provider: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly redactSecrets?: readonly string[];
  readonly maxEventBytes?: number;
  readonly onDispose?: (abortUnderlying: boolean) => void;
}

function resolveMaxEventBytes(maxEventBytes: number | undefined): number {
  if (maxEventBytes !== undefined && Number.isFinite(maxEventBytes) && maxEventBytes > 0) {
    return Math.floor(maxEventBytes);
  }
  return DEFAULT_MAX_STREAM_EVENT_BYTES;
}

function assertWithinStreamLimit(
  currentBytes: number,
  limit: number,
  provider: string,
  format: "SSE" | "NDJSON",
): void {
  if (currentBytes > limit) {
    throw new ProviderError(
      `${provider} ${format} stream event exceeded maximum allowed size (${limit} bytes).`,
      {
        provider,
        code: "invalid_response",
        retryable: false,
      },
    );
  }
}

function createAbortError(
  provider: string,
  reason: unknown,
  redact: (text: string) => string,
): ProviderError {
  return new ProviderError(`${provider} stream was aborted`, {
    provider,
    code: "aborted",
    retryable: false,
    ...(reason !== undefined ? { cause: sanitizeErrorCause(reason, redact) } : {}),
  });
}

async function readChunkWithControls(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: StreamReadOptions,
  redact: (text: string) => string,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> {
  const { provider, signal, timeoutMs } = options;

  if (signal?.aborted) {
    throw createAbortError(provider, signal.reason, redact);
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const readPromise = reader.read();

  const controlPromises: Promise<never>[] = [];

  if (signal !== undefined) {
    controlPromises.push(
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          reject(createAbortError(provider, signal.reason, redact));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }

  if (timeoutMs !== undefined && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    controlPromises.push(
      new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(
            new ProviderError(`${provider} stream timed out after ${timeoutMs}ms`, {
              provider,
              code: "timeout",
              retryable: true,
            }),
          );
        }, timeoutMs);
      }),
    );
  }

  try {
    if (controlPromises.length === 0) {
      return await readPromise;
    }
    return await Promise.race([readPromise, ...controlPromises]);
  } catch (error: unknown) {
    if (error instanceof ProviderError) {
      // Suppress unhandled rejection if the underlying read rejects after cancel.
      void readPromise.catch(() => {});
      throw error;
    }

    if (signal?.aborted) {
      throw createAbortError(provider, signal.reason ?? error, redact);
    }

    const detail = error instanceof Error ? redact(error.message) : redact(String(error));
    throw new ProviderError(`${provider} stream read failed: ${detail}`, {
      provider,
      code: "network",
      retryable: true,
      cause: sanitizeErrorCause(error, redact),
    });
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function* decodeUtf8Chunks(
  body: ReadableStream<Uint8Array>,
  options: StreamReadOptions,
): AsyncIterable<string> {
  const redact = (text: string) => redactCredentials(text, options.redactSecrets);
  const decoder = new TextDecoder("utf-8");
  const reader = body.getReader();
  let completedNormally = false;

  try {
    while (true) {
      const result = await readChunkWithControls(reader, options, redact);
      if (result.done) {
        completedNormally = true;
        const trailing = decoder.decode();
        if (trailing.length > 0) {
          yield trailing;
        }
        break;
      }

      if (result.value.byteLength > 0) {
        const decoded = decoder.decode(result.value, { stream: true });
        if (decoded.length > 0) {
          yield decoded;
        }
      }
    }
  } finally {
    options.onDispose?.(!completedNormally);
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors when stream is already closed or errored.
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors if lock was already released.
    }
  }
}

/**
 * Parses Server-Sent Events (SSE) payloads from a byte stream, emitting the
 * joined `data:` payload string for each complete event. Handles fragmented
 * chunks, multi-byte UTF-8 characters split across chunks, and `\r\n` / `\n`
 * line endings.
 */
export async function* parseSseDataEvents(
  body: ReadableStream<Uint8Array>,
  options: StreamReadOptions,
): AsyncIterable<string> {
  const maxEventBytes = resolveMaxEventBytes(options.maxEventBytes);
  let buffer = "";
  let dataLines: string[] = [];
  let dataBytes = 0;

  const flushEvent = (): string | undefined => {
    if (dataLines.length === 0) {
      return undefined;
    }
    const payload = dataLines.join("\n");
    dataLines = [];
    dataBytes = 0;
    return payload;
  };

  for await (const chunk of decodeUtf8Chunks(body, options)) {
    buffer += chunk;
    assertWithinStreamLimit(buffer.length + dataBytes, maxEventBytes, options.provider, "SSE");

    while (true) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        break;
      }

      let line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }

      if (line.length === 0) {
        const event = flushEvent();
        if (event !== undefined) {
          yield event;
        }
        continue;
      }

      if (line.startsWith(":")) {
        continue;
      }

      if (line.startsWith("data:")) {
        let value = line.slice(5);
        if (value.startsWith(" ")) {
          value = value.slice(1);
        }
        dataBytes += value.length + 1;
        assertWithinStreamLimit(dataBytes, maxEventBytes, options.provider, "SSE");
        dataLines.push(value);
      }
    }
  }

  // Handle a final line without a trailing newline at EOF.
  if (buffer.length > 0) {
    let line = buffer;
    if (line.endsWith("\r")) {
      line = line.slice(0, -1);
    }
    if (line.startsWith("data:")) {
      let value = line.slice(5);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
      dataLines.push(value);
    }
  }

  const trailingEvent = flushEvent();
  if (trailingEvent !== undefined) {
    yield trailingEvent;
  }
}

/**
 * Parses newline-delimited JSON (NDJSON) lines from a byte stream, handling
 * fragmented chunks, split UTF-8 bytes, and `\r\n` / `\n` line endings.
 */
export async function* parseNdjsonLines(
  body: ReadableStream<Uint8Array>,
  options: StreamReadOptions,
): AsyncIterable<string> {
  const maxEventBytes = resolveMaxEventBytes(options.maxEventBytes);
  let buffer = "";

  for await (const chunk of decodeUtf8Chunks(body, options)) {
    buffer += chunk;
    assertWithinStreamLimit(buffer.length, maxEventBytes, options.provider, "NDJSON");

    while (true) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        break;
      }

      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        yield line;
      }
    }
  }

  const trailing = buffer.trim();
  if (trailing.length > 0) {
    yield trailing;
  }
}
