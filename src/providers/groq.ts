import type { JsonObject, ProviderMetadata } from "../core/messages.js";
import {
  type ChatCompletionResponsePayload,
  chatCompletionErrorResponseSchema,
  executeChatCompletions,
  normalizeHttpBaseUrl,
  streamChatCompletions,
} from "./adapters/chat-completions.js";
import { ProviderError } from "./errors.js";
import { GROQ_FREE_TIER_MODELS, GROQ_PROVIDER_ID, getGroqFreeTierModel } from "./models.js";
import { extractJsonErrorMessage, type FetchLike, type HttpErrorContext } from "./shared/http.js";
import type {
  LLMProvider,
  ModelInfo,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
} from "./types.js";

export const GROQ_DEFAULT_BASE_URL = "https://api.groq.com/openai/v1";
const GROQ_DEFAULT_TIMEOUT_MS = 30_000;

const GROQ_RATE_LIMIT_HEADERS = [
  "x-ratelimit-limit-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
  "retry-after",
] as const;

export interface GroqProviderConfig {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly freeTierModels?: readonly ModelInfo[];
  readonly fetch?: FetchLike;
}

export function extractGroqMessageMetadata(
  payload: ChatCompletionResponsePayload,
  headers: Headers,
): ProviderMetadata | undefined {
  const data: Record<string, string | JsonObject> = {};

  if (payload.id) {
    data.responseId = payload.id;
  }

  const rateLimit: Record<string, string> = {};
  for (const headerName of GROQ_RATE_LIMIT_HEADERS) {
    const value = headers.get(headerName);
    if (value !== null && value.trim().length > 0) {
      rateLimit[headerName] = value.trim();
    }
  }

  if (Object.keys(rateLimit).length > 0) {
    data.rateLimit = rateLimit;
  }

  if (Object.keys(data).length === 0) {
    return undefined;
  }

  return {
    provider: GROQ_PROVIDER_ID,
    data,
  };
}

export function mapGroqHttpError(context: HttpErrorContext): ProviderError | undefined {
  const parsedError = chatCompletionErrorResponseSchema.safeParse(context.data);
  const rawMessage = parsedError.success
    ? parsedError.data.error.message
    : extractJsonErrorMessage(context.data);
  const errorCode = parsedError.success ? (parsedError.data.error.code ?? undefined) : undefined;
  const sanitizedDetail = rawMessage ? context.redact(rawMessage) : undefined;
  const lowerDetail = (sanitizedDetail ?? "").toLowerCase();
  const lowerCode = (errorCode ?? "").toLowerCase();

  if (context.status === 401 || context.status === 403) {
    const suffix = sanitizedDetail ? `: ${sanitizedDetail}` : "";
    return new ProviderError(
      `Groq authentication or permission failed (HTTP ${context.status}). Check GROQ_API_KEY and organization permissions${suffix}`,
      {
        provider: GROQ_PROVIDER_ID,
        code: "authentication",
        retryable: false,
        statusCode: context.status,
      },
    );
  }

  if (context.status === 404) {
    const suffix = sanitizedDetail ? `: ${sanitizedDetail}` : "";
    return new ProviderError(`Groq model or endpoint not found (HTTP 404)${suffix}`, {
      provider: GROQ_PROVIDER_ID,
      code: "model_not_found",
      retryable: false,
      statusCode: 404,
    });
  }

  if (context.status === 413) {
    const suffix = sanitizedDetail ? `: ${sanitizedDetail}` : "";
    return new ProviderError(
      `Groq request exceeded maximum payload or free-tier TPM size limit (HTTP 413)${suffix}`,
      {
        provider: GROQ_PROVIDER_ID,
        code: "context_length",
        retryable: false,
        statusCode: 413,
      },
    );
  }

  if (context.status === 429) {
    const isQuotaOrBillingExhausted =
      lowerCode.includes("quota") ||
      lowerDetail.includes("insufficient_quota") ||
      lowerDetail.includes("billing") ||
      lowerDetail.includes("credits") ||
      lowerDetail.includes("tokens per day") ||
      lowerDetail.includes("requests per day") ||
      lowerDetail.includes("tpd") ||
      lowerDetail.includes("rpd");

    const guidance = isQuotaOrBillingExhausted
      ? "Groq free-tier quota exhausted (Herbie will not automatically switch to paid inference)."
      : "Groq rate limit exceeded.";
    const suffix = sanitizedDetail ? ` ${sanitizedDetail}` : "";

    return new ProviderError(`${guidance}${suffix}`, {
      provider: GROQ_PROVIDER_ID,
      code: "rate_limit",
      retryable: !isQuotaOrBillingExhausted,
      statusCode: 429,
      ...(context.retryAfterMs !== undefined ? { retryAfterMs: context.retryAfterMs } : {}),
    });
  }

  if (context.status === 400 || context.status === 422) {
    if (
      lowerCode.includes("context_length") ||
      lowerDetail.includes("context length") ||
      lowerDetail.includes("maximum context")
    ) {
      return new ProviderError(
        `Groq context length exceeded (HTTP ${context.status})${sanitizedDetail ? `: ${sanitizedDetail}` : ""}`,
        {
          provider: GROQ_PROVIDER_ID,
          code: "context_length",
          retryable: false,
          statusCode: context.status,
        },
      );
    }

    if (
      lowerCode.includes("model_not_found") ||
      lowerCode.includes("model_decommissioned") ||
      lowerDetail.includes("decommissioned") ||
      lowerDetail.includes("does not exist")
    ) {
      return new ProviderError(
        `Groq model unavailable (HTTP ${context.status})${sanitizedDetail ? `: ${sanitizedDetail}` : ""}`,
        {
          provider: GROQ_PROVIDER_ID,
          code: "model_not_found",
          retryable: false,
          statusCode: context.status,
        },
      );
    }

    if (lowerDetail.includes("does not support") || lowerDetail.includes("unsupported")) {
      return new ProviderError(
        `Groq unsupported feature (HTTP ${context.status})${sanitizedDetail ? `: ${sanitizedDetail}` : ""}`,
        {
          provider: GROQ_PROVIDER_ID,
          code: "unsupported_feature",
          retryable: false,
          statusCode: context.status,
        },
      );
    }

    return new ProviderError(
      `Groq rejected the request (HTTP ${context.status})${sanitizedDetail ? `: ${sanitizedDetail}` : ""}`,
      {
        provider: GROQ_PROVIDER_ID,
        code: "invalid_request",
        retryable: false,
        statusCode: context.status,
      },
    );
  }

  if (context.status === 498) {
    return new ProviderError(
      `Groq capacity exceeded (HTTP 498)${sanitizedDetail ? `: ${sanitizedDetail}` : ""}`,
      {
        provider: GROQ_PROVIDER_ID,
        code: "server_error",
        retryable: true,
        statusCode: 498,
        ...(context.retryAfterMs !== undefined ? { retryAfterMs: context.retryAfterMs } : {}),
      },
    );
  }

  if (context.status === 499) {
    return new ProviderError(
      `Groq cancelled the request (HTTP 499)${sanitizedDetail ? `: ${sanitizedDetail}` : ""}`,
      {
        provider: GROQ_PROVIDER_ID,
        code: "aborted",
        retryable: false,
        statusCode: 499,
      },
    );
  }

  if (context.status >= 500 && context.status <= 599) {
    return new ProviderError(
      `Groq server error (HTTP ${context.status})${sanitizedDetail ? `: ${sanitizedDetail}` : ""}`,
      {
        provider: GROQ_PROVIDER_ID,
        code: "server_error",
        retryable: true,
        statusCode: context.status,
        ...(context.retryAfterMs !== undefined ? { retryAfterMs: context.retryAfterMs } : {}),
      },
    );
  }

  return undefined;
}

export class GroqProvider implements LLMProvider {
  readonly id = GROQ_PROVIDER_ID;
  readonly name = "Groq";

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly freeTierModels: readonly ModelInfo[];
  private readonly fetchImpl: FetchLike | undefined;

  constructor(config: GroqProviderConfig) {
    const trimmedKey = config.apiKey.trim();
    if (!trimmedKey) {
      throw new ProviderError(
        "GROQ_API_KEY is required to initialize the Groq provider. Set GROQ_API_KEY in your environment.",
        {
          provider: GROQ_PROVIDER_ID,
          code: "authentication",
          retryable: false,
        },
      );
    }

    this.apiKey = trimmedKey;
    this.baseUrl = normalizeHttpBaseUrl(config.baseUrl ?? GROQ_DEFAULT_BASE_URL, GROQ_PROVIDER_ID);
    this.timeoutMs = config.timeoutMs ?? GROQ_DEFAULT_TIMEOUT_MS;
    this.freeTierModels = config.freeTierModels ?? GROQ_FREE_TIER_MODELS;
    this.fetchImpl = config.fetch;
  }

  listModels(): readonly ModelInfo[] {
    return [...this.freeTierModels];
  }

  private resolveModelInfo(request: ProviderRequest): ModelInfo {
    if (request.model.provider !== GROQ_PROVIDER_ID) {
      throw new ProviderError(
        `Groq provider received request targeting provider "${request.model.provider}".`,
        {
          provider: GROQ_PROVIDER_ID,
          code: "invalid_request",
          retryable: false,
        },
      );
    }

    const modelId = request.model.id.trim();
    if (!modelId) {
      throw new ProviderError("Groq model ID cannot be empty.", {
        provider: GROQ_PROVIDER_ID,
        code: "invalid_request",
        retryable: false,
      });
    }

    const modelInfo = getGroqFreeTierModel(modelId, this.freeTierModels);
    if (!modelInfo) {
      const allowed = this.freeTierModels.map((model) => model.id).join(", ");
      throw new ProviderError(
        `Groq model "${modelId}" is not in Herbie's verified free-tier model catalog. Allowed free-tier models: ${allowed || "(none configured)"}.`,
        {
          provider: GROQ_PROVIDER_ID,
          code: "unsupported_feature",
          retryable: false,
        },
      );
    }

    return modelInfo;
  }

  async generate(request: ProviderRequest): Promise<ProviderResponse> {
    const modelInfo = this.resolveModelInfo(request);

    return executeChatCompletions({
      providerId: GROQ_PROVIDER_ID,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      request,
      modelInfo,
      timeoutMs: this.timeoutMs,
      ...(this.fetchImpl !== undefined ? { fetch: this.fetchImpl } : {}),
      mapHttpError: mapGroqHttpError,
      extractMessageMetadata: extractGroqMessageMetadata,
    });
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    const modelInfo = this.resolveModelInfo(request);

    yield* streamChatCompletions({
      providerId: GROQ_PROVIDER_ID,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      request,
      modelInfo,
      timeoutMs: this.timeoutMs,
      ...(this.fetchImpl !== undefined ? { fetch: this.fetchImpl } : {}),
      mapHttpError: mapGroqHttpError,
      extractMessageMetadata: extractGroqMessageMetadata,
    });
  }
}

export { GROQ_FREE_TIER_MODELS, GROQ_PROVIDER_ID, getGroqFreeTierModel } from "./models.js";
