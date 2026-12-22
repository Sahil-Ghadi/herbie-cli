import {
  assertLocalOllamaBaseUrl,
  executeOllamaChat,
  fetchOllamaLocalModels,
  fetchOllamaModelCapabilities,
  OLLAMA_DEFAULT_BASE_URL,
  OLLAMA_PROVIDER_ID,
  streamOllamaChat,
} from "./adapters/ollama-native.js";
import { ProviderError } from "./errors.js";
import type { FetchLike } from "./shared/http.js";
import type {
  LLMProvider,
  ModelCapabilities,
  ModelInfo,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
} from "./types.js";

const OLLAMA_DEFAULT_TIMEOUT_MS = 120_000;

export interface OllamaProviderConfig {
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly modelCapabilities?: Readonly<Record<string, ModelCapabilities>>;
  readonly fetch?: FetchLike;
}

export interface OllamaRequestControlOptions {
  readonly signal?: AbortSignal;
}

export class OllamaProvider implements LLMProvider {
  readonly id = OLLAMA_PROVIDER_ID;
  readonly name = "Ollama";
  readonly baseUrl: string;

  private readonly timeoutMs: number;
  private readonly modelCapabilities: Readonly<Record<string, ModelCapabilities>>;
  private readonly fetchImpl: FetchLike | undefined;

  constructor(config: OllamaProviderConfig = {}) {
    this.baseUrl = assertLocalOllamaBaseUrl(config.baseUrl ?? OLLAMA_DEFAULT_BASE_URL);
    this.timeoutMs = config.timeoutMs ?? OLLAMA_DEFAULT_TIMEOUT_MS;
    this.modelCapabilities = config.modelCapabilities ?? {};
    this.fetchImpl = config.fetch;
  }

  private wrapConnectionError(error: unknown): never {
    if (error instanceof ProviderError && error.details.code === "network") {
      throw new ProviderError(
        `Unable to connect to local Ollama service at ${this.baseUrl}. Ensure Ollama is installed and running (e.g., "ollama serve"). (${error.message})`,
        {
          provider: OLLAMA_PROVIDER_ID,
          code: "network",
          retryable: true,
          ...(error.details.cause !== undefined ? { cause: error.details.cause } : {}),
        },
      );
    }

    throw error;
  }

  async listModels(options?: OllamaRequestControlOptions): Promise<readonly ModelInfo[]> {
    try {
      return await fetchOllamaLocalModels({
        baseUrl: this.baseUrl,
        timeoutMs: this.timeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        ...(this.fetchImpl !== undefined ? { fetch: this.fetchImpl } : {}),
      });
    } catch (error: unknown) {
      return this.wrapConnectionError(error);
    }
  }

  async inspectModelCapabilities(
    modelId: string,
    options?: OllamaRequestControlOptions,
  ): Promise<ModelCapabilities> {
    try {
      return await fetchOllamaModelCapabilities(modelId, {
        baseUrl: this.baseUrl,
        timeoutMs: this.timeoutMs,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        ...(this.fetchImpl !== undefined ? { fetch: this.fetchImpl } : {}),
      });
    } catch (error: unknown) {
      return this.wrapConnectionError(error);
    }
  }

  async generate(request: ProviderRequest): Promise<ProviderResponse> {
    const knownCapabilities = this.modelCapabilities[request.model.id.trim()];

    try {
      return await executeOllamaChat(
        request,
        {
          baseUrl: this.baseUrl,
          timeoutMs: this.timeoutMs,
          ...(request.options?.signal !== undefined ? { signal: request.options.signal } : {}),
          ...(this.fetchImpl !== undefined ? { fetch: this.fetchImpl } : {}),
        },
        knownCapabilities,
      );
    } catch (error: unknown) {
      return this.wrapConnectionError(error);
    }
  }

  async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
    const knownCapabilities = this.modelCapabilities[request.model.id.trim()];

    try {
      yield* streamOllamaChat(
        request,
        {
          baseUrl: this.baseUrl,
          timeoutMs: this.timeoutMs,
          ...(request.options?.signal !== undefined ? { signal: request.options.signal } : {}),
          ...(this.fetchImpl !== undefined ? { fetch: this.fetchImpl } : {}),
        },
        knownCapabilities,
      );
    } catch (error: unknown) {
      this.wrapConnectionError(error);
    }
  }
}

export {
  assertLocalOllamaBaseUrl,
  isOllamaCloudModelId,
  OLLAMA_DEFAULT_BASE_URL,
  OLLAMA_PROVIDER_ID,
} from "./adapters/ollama-native.js";
