import { Agent } from "../core/agent.js";
import { sanitizeMessagesForModelSwitch } from "../core/context.js";
import type { AccumulatedTokenUsage, AgentEvent, AgentRunResult } from "../core/events.js";
import type { ConversationContext, JsonObject, ProviderMetadata } from "../core/messages.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { ModelRef } from "../providers/types.js";
import type { ToolPermissionHandler } from "../tools/permissions.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { RateLimitSnapshot } from "./ui/renderer.js";

export type SessionTokenUsage = AccumulatedTokenUsage;

export interface ModelSwitchOutcome {
  readonly model: ModelRef;
  readonly sanitizedMetadata: boolean;
}

export interface CliSessionOptions {
  readonly providers: ProviderRegistry;
  readonly model: ModelRef;
  readonly systemPrompt: string;
  readonly tools?: ToolRegistry;
  readonly permissionHandler?: ToolPermissionHandler;
  readonly workspace?: string;
  readonly redactSecrets?: readonly string[];
  readonly maxIterations?: number;
  readonly maxToolCalls?: number;
}

export interface SessionRunOptions {
  readonly signal?: AbortSignal;
  readonly stream?: boolean;
  readonly onEvent?: (event: AgentEvent) => void;
}

export { sanitizeMessagesForModelSwitch as sanitizeHistoryForModelSwitch };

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
 * Thin CLI session facade wrapping the UI-independent `Agent` runtime and
 * tracking provider rate-limit snapshots for `/status`.
 */
export class CliSession {
  private readonly agent: Agent;
  private rateLimit: RateLimitSnapshot | undefined;

  constructor(options: CliSessionOptions) {
    this.agent = new Agent({
      providers: options.providers,
      model: options.model,
      systemPrompt: options.systemPrompt,
      ...(options.tools !== undefined ? { tools: options.tools } : {}),
      ...(options.permissionHandler !== undefined
        ? { permissionHandler: options.permissionHandler }
        : {}),
      ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
      ...(options.redactSecrets !== undefined ? { redactSecrets: options.redactSecrets } : {}),
      ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
      ...(options.maxToolCalls !== undefined ? { maxToolCalls: options.maxToolCalls } : {}),
    });
  }

  isRunning(): boolean {
    return this.agent.isRunning();
  }

  getModel(): ModelRef {
    return this.agent.getModel();
  }

  getContext(): ConversationContext {
    return this.agent.getContext();
  }

  getMessageCount(): number {
    return this.agent.getMessageCount();
  }

  getUsage(): SessionTokenUsage {
    return this.agent.getUsage();
  }

  getRateLimit(): RateLimitSnapshot | undefined {
    return this.rateLimit;
  }

  clearHistory(): void {
    this.agent.clearHistory();
  }

  switchModel(nextModel: ModelRef): ModelSwitchOutcome {
    const previousProvider = this.agent.getModel().provider;
    if (previousProvider !== nextModel.provider) {
      this.rateLimit = undefined;
    }

    return this.agent.switchModel(nextModel);
  }

  async run(userInput: string, options?: SessionRunOptions): Promise<AgentRunResult> {
    const result = await this.agent.run(userInput, {
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(options?.stream !== undefined ? { stream: options.stream } : {}),
      onEvent: (event) => {
        if (event.type === "assistant_message") {
          const snapshot = extractRateLimitFromMetadata(event.message.metadata);
          if (snapshot !== undefined) {
            this.rateLimit = snapshot;
          }
        }
        options?.onEvent?.(event);
      },
    });

    const finalSnapshot = extractRateLimitFromMetadata(result.finalMessage.metadata);
    if (finalSnapshot !== undefined) {
      this.rateLimit = finalSnapshot;
    }

    return result;
  }
}
