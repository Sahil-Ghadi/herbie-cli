import type {
  AssistantContent,
  AssistantMessage,
  ConversationContext,
  JsonObject,
  Message,
  ProviderMetadata,
} from "../core/messages.js";
import { ProviderError } from "../providers/errors.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type {
  ModelRef,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
  TokenUsage,
} from "../providers/types.js";
import type { RateLimitSnapshot } from "./ui/renderer.js";

export interface SessionTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
}

export interface ModelSwitchOutcome {
  readonly model: ModelRef;
  readonly sanitizedMetadata: boolean;
}

export interface CliSessionOptions {
  readonly providers: ProviderRegistry;
  readonly model: ModelRef;
  readonly systemPrompt: string;
}

export interface SessionStreamOptions {
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: ProviderStreamEvent) => void;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractRateLimitFromMetadata(
  metadata: ProviderMetadata | undefined,
): RateLimitSnapshot | undefined {
  if (metadata?.provider !== "groq") {
    return undefined;
  }

  const rawRateLimit = metadata.data.rateLimit;
  if (typeof rawRateLimit !== "object" || rawRateLimit === null || Array.isArray(rawRateLimit)) {
    return undefined;
  }

  const record = rawRateLimit as JsonObject;
  const limitRequests = asString(record["x-ratelimit-limit-requests"]);
  const remainingRequests = asString(record["x-ratelimit-remaining-requests"]);
  const resetRequests = asString(record["x-ratelimit-reset-requests"]);
  const limitTokens = asString(record["x-ratelimit-limit-tokens"]);
  const remainingTokens = asString(record["x-ratelimit-remaining-tokens"]);
  const resetTokens = asString(record["x-ratelimit-reset-tokens"]);

  if (
    limitRequests === undefined &&
    remainingRequests === undefined &&
    resetRequests === undefined &&
    limitTokens === undefined &&
    remainingTokens === undefined &&
    resetTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(limitRequests !== undefined ? { limitRequests } : {}),
    ...(remainingRequests !== undefined ? { remainingRequests } : {}),
    ...(resetRequests !== undefined ? { resetRequests } : {}),
    ...(limitTokens !== undefined ? { limitTokens } : {}),
    ...(remainingTokens !== undefined ? { remainingTokens } : {}),
    ...(resetTokens !== undefined ? { resetTokens } : {}),
  };
}

/**
 * Strips provider- and model-specific metadata (and thinking traces) from
 * historical messages when switching providers or models so opaque provider
 * tokens or foreign signatures are never replayed incompatibly.
 */
export function sanitizeHistoryForModelSwitch(
  messages: readonly Message[],
  previousModel: ModelRef,
  nextModel: ModelRef,
): { readonly messages: readonly Message[]; readonly sanitized: boolean } {
  const providerChanged = previousModel.provider !== nextModel.provider;
  const modelChanged = previousModel.id !== nextModel.id;

  if (!providerChanged && !modelChanged) {
    return { messages, sanitized: false };
  }

  let sanitized = false;
  const nextMessages: Message[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      let userChanged = false;
      const cleanedContent = message.content.map((block) => {
        if (block.type === "text" && block.metadata !== undefined) {
          userChanged = true;
          sanitized = true;
          return { type: "text" as const, text: block.text };
        }
        return block;
      });
      nextMessages.push(userChanged ? { role: "user", content: cleanedContent } : message);
      continue;
    }

    if (message.role === "tool") {
      let toolChanged = false;
      const cleanedContent = message.content.map((block) => {
        if (block.type === "text" && block.metadata !== undefined) {
          toolChanged = true;
          sanitized = true;
          return { type: "text" as const, text: block.text };
        }
        return block;
      });
      nextMessages.push(
        toolChanged
          ? {
              role: "tool",
              toolCallId: message.toolCallId,
              toolName: message.toolName,
              content: cleanedContent,
              isError: message.isError,
            }
          : message,
      );
      continue;
    }

    // AssistantMessage: remove provider/model metadata and model-specific thinking blocks.
    let assistantChanged = message.metadata !== undefined;
    if (assistantChanged) {
      sanitized = true;
    }

    const cleanedBlocks: AssistantContent[] = [];
    for (const block of message.content) {
      if (block.type === "thinking") {
        assistantChanged = true;
        sanitized = true;
        continue;
      }

      if (block.type === "text") {
        if (block.metadata !== undefined) {
          assistantChanged = true;
          sanitized = true;
          cleanedBlocks.push({ type: "text", text: block.text });
        } else {
          cleanedBlocks.push(block);
        }
        continue;
      }

      if (block.metadata !== undefined) {
        assistantChanged = true;
        sanitized = true;
        cleanedBlocks.push({
          type: "tool_call",
          id: block.id,
          name: block.name,
          arguments: block.arguments,
        });
      } else {
        cleanedBlocks.push(block);
      }
    }

    if (!assistantChanged) {
      nextMessages.push(message);
    } else if (cleanedBlocks.length > 0) {
      const cleanedAssistant: AssistantMessage = {
        role: "assistant",
        content: cleanedBlocks,
      };
      nextMessages.push(cleanedAssistant);
    }
  }

  return { messages: nextMessages, sanitized };
}

export class CliSession {
  private readonly providers: ProviderRegistry;
  private model: ModelRef;
  private context: ConversationContext;
  private usage: SessionTokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
  };
  private rateLimit: RateLimitSnapshot | undefined;

  constructor(options: CliSessionOptions) {
    this.providers = options.providers;
    this.model = options.model;
    this.context = {
      systemPrompt: options.systemPrompt,
      messages: [],
    };
  }

  getModel(): ModelRef {
    return this.model;
  }

  getContext(): ConversationContext {
    return this.context;
  }

  getMessageCount(): number {
    return this.context.messages.length;
  }

  getUsage(): SessionTokenUsage {
    return this.usage;
  }

  getRateLimit(): RateLimitSnapshot | undefined {
    return this.rateLimit;
  }

  clearHistory(): void {
    this.context = {
      systemPrompt: this.context.systemPrompt,
      messages: [],
    };
  }

  switchModel(nextModel: ModelRef): ModelSwitchOutcome {
    const previousModel = this.model;
    const { messages, sanitized } = sanitizeHistoryForModelSwitch(
      this.context.messages,
      previousModel,
      nextModel,
    );

    if (previousModel.provider !== nextModel.provider) {
      this.rateLimit = undefined;
    }

    this.model = nextModel;
    this.context = {
      systemPrompt: this.context.systemPrompt,
      messages,
    };

    return {
      model: nextModel,
      sanitizedMetadata: sanitized,
    };
  }

  private commitTurn(
    candidateContext: ConversationContext,
    response: ProviderResponse,
    fallbackUsage?: TokenUsage,
  ): void {
    this.context = {
      systemPrompt: this.context.systemPrompt,
      messages: [...candidateContext.messages, response.message],
    };

    const usage = response.usage ?? fallbackUsage;
    if (usage !== undefined) {
      this.usage = {
        inputTokens: this.usage.inputTokens + usage.inputTokens,
        outputTokens: this.usage.outputTokens + usage.outputTokens,
        cachedInputTokens: this.usage.cachedInputTokens + (usage.cachedInputTokens ?? 0),
      };
    }

    const latestRateLimit = extractRateLimitFromMetadata(response.message.metadata);
    if (latestRateLimit !== undefined) {
      this.rateLimit = latestRateLimit;
    }
  }

  private prepareRequest(
    userInput: string,
    signal?: AbortSignal,
  ): {
    readonly candidateContext: ConversationContext;
    readonly request: ProviderRequest;
  } {
    const trimmed = userInput.trim();
    if (trimmed.length === 0) {
      throw new ProviderError("Prompt cannot be empty.", {
        provider: this.model.provider,
        code: "invalid_request",
        retryable: false,
      });
    }

    if (!this.providers.has(this.model.provider)) {
      throw new ProviderError(`Provider "${this.model.provider}" is not configured.`, {
        provider: this.model.provider,
        code: "authentication",
        retryable: false,
      });
    }

    const candidateContext: ConversationContext = {
      systemPrompt: this.context.systemPrompt,
      messages: [
        ...this.context.messages,
        {
          role: "user",
          content: [{ type: "text", text: trimmed }],
        },
      ],
    };

    const request: ProviderRequest = {
      model: this.model,
      context: candidateContext,
      ...(signal !== undefined ? { options: { signal } } : {}),
    };

    return { candidateContext, request };
  }

  async send(userInput: string, signal?: AbortSignal): Promise<ProviderResponse> {
    const { candidateContext, request } = this.prepareRequest(userInput, signal);
    const provider = this.providers.get(this.model.provider);
    const response = await provider.generate(request);

    // Commit history, usage, and rate-limit snapshot only after a successful response.
    this.commitTurn(candidateContext, response);
    return response;
  }

  async sendStream(userInput: string, options?: SessionStreamOptions): Promise<ProviderResponse> {
    const { candidateContext, request } = this.prepareRequest(userInput, options?.signal);
    const provider = this.providers.get(this.model.provider);

    if (typeof provider.stream !== "function") {
      const response = await provider.generate(request);
      this.commitTurn(candidateContext, response);
      options?.onEvent?.({ type: "done", response });
      return response;
    }

    let finalResponse: ProviderResponse | undefined;
    let streamUsage: TokenUsage | undefined;

    for await (const event of provider.stream(request)) {
      if (event.type === "usage") {
        streamUsage = event.usage;
      } else if (event.type === "done") {
        finalResponse = event.response;
      }
      options?.onEvent?.(event);
    }

    if (finalResponse === undefined) {
      throw new ProviderError(`${this.model.provider} stream ended without a completion event.`, {
        provider: this.model.provider,
        code: "network",
        retryable: true,
      });
    }

    // Commit history, usage, and rate-limit snapshot only after clean stream completion.
    this.commitTurn(candidateContext, finalResponse, streamUsage);
    return finalResponse;
  }
}
