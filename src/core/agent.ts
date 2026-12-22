import type { ProviderRegistry } from "../providers/registry.js";
import type { ModelRef } from "../providers/types.js";
import type { ToolPermissionHandler } from "../tools/permissions.js";
import type { ToolRegistry } from "../tools/registry.js";
import { type AgentLoopOptions, runAgentLoop } from "./agent-loop.js";
import {
  appendUserText,
  clearMessages,
  createConversationContext,
  sanitizeMessagesForModelSwitch,
} from "./context.js";
import { AgentError } from "./errors.js";
import type { AccumulatedTokenUsage, AgentEvent, AgentRunResult } from "./events.js";
import type { ConversationContext } from "./messages.js";

export interface AgentConfig {
  readonly providers: ProviderRegistry;
  readonly model: ModelRef;
  readonly systemPrompt: string;
  readonly tools?: ToolRegistry;
  /**
   * Permission handler for tool calls. Defaults to fail-closed when omitted.
   */
  readonly permissionHandler?: ToolPermissionHandler;
  readonly stream?: boolean;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly maxIterations?: number;
  readonly maxToolCalls?: number;
  readonly maxRepeatedToolCalls?: number;
  readonly toolTimeoutMs?: number;
  readonly maxToolOutputChars?: number;
  readonly workspace?: string;
  readonly redactSecrets?: readonly string[];
}

export interface AgentRunOptions {
  readonly signal?: AbortSignal;
  readonly stream?: boolean;
  readonly onEvent?: (event: AgentEvent) => void;
}

export interface AgentModelSwitchResult {
  readonly model: ModelRef;
  readonly sanitizedMetadata: boolean;
}

/**
 * Stateful, UI-independent autonomous agent wrapping `runAgentLoop`.
 * Commits conversation history and token usage transactionally only after clean
 * completion so failures or cancellations never leave orphaned tool calls in history.
 */
export class Agent {
  private readonly config: AgentConfig;
  private context: ConversationContext;
  private model: ModelRef;
  private running = false;
  private usage: AccumulatedTokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
  };

  constructor(config: AgentConfig) {
    this.config = config;
    this.model = config.model;
    this.context = createConversationContext(config.systemPrompt);
  }

  isRunning(): boolean {
    return this.running;
  }

  getContext(): ConversationContext {
    return this.context;
  }

  getModel(): ModelRef {
    return this.model;
  }

  getUsage(): AccumulatedTokenUsage {
    return this.usage;
  }

  getMessageCount(): number {
    return this.context.messages.length;
  }

  private assertIdle(operation: string): void {
    if (this.running) {
      throw new AgentError(
        `Cannot ${operation} while an agent run is already in progress. Wait for completion or cancel the active run first.`,
        {
          code: "concurrent_run",
          recoverable: true,
          context: this.context,
        },
      );
    }
  }

  private recordUsage(delta: AccumulatedTokenUsage | undefined): void {
    if (!delta) {
      return;
    }

    if (delta.inputTokens === 0 && delta.outputTokens === 0 && delta.cachedInputTokens === 0) {
      return;
    }

    this.usage = {
      inputTokens: this.usage.inputTokens + delta.inputTokens,
      outputTokens: this.usage.outputTokens + delta.outputTokens,
      cachedInputTokens: this.usage.cachedInputTokens + delta.cachedInputTokens,
    };
  }

  clearHistory(): void {
    this.assertIdle("clear history");
    this.context = clearMessages(this.context);
  }

  switchModel(nextModel: ModelRef): AgentModelSwitchResult {
    this.assertIdle("switch models");
    const previousModel = this.model;
    const { messages, sanitized } = sanitizeMessagesForModelSwitch(
      this.context.messages,
      previousModel,
      nextModel,
    );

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

  async run(userInput: string, options?: AgentRunOptions): Promise<AgentRunResult> {
    this.assertIdle("start a new run");

    const trimmed = userInput.trim();
    if (trimmed.length === 0) {
      throw new AgentError("User input cannot be empty.", {
        code: "invalid_configuration",
        recoverable: false,
        context: this.context,
      });
    }

    if (!this.config.providers.has(this.model.provider)) {
      throw new AgentError(`Provider "${this.model.provider}" is not registered.`, {
        code: "invalid_configuration",
        recoverable: false,
        context: this.context,
      });
    }

    const provider = this.config.providers.get(this.model.provider);
    const candidateContext = appendUserText(this.context, trimmed);
    const stream = options?.stream ?? this.config.stream;

    const loopOptions: AgentLoopOptions = {
      provider,
      model: this.model,
      context: candidateContext,
      ...(this.config.tools !== undefined ? { tools: this.config.tools } : {}),
      ...(this.config.permissionHandler !== undefined
        ? { permissionHandler: this.config.permissionHandler }
        : {}),
      ...(stream !== undefined ? { stream } : {}),
      ...(this.config.temperature !== undefined ? { temperature: this.config.temperature } : {}),
      ...(this.config.maxTokens !== undefined ? { maxTokens: this.config.maxTokens } : {}),
      ...(this.config.maxIterations !== undefined
        ? { maxIterations: this.config.maxIterations }
        : {}),
      ...(this.config.maxToolCalls !== undefined ? { maxToolCalls: this.config.maxToolCalls } : {}),
      ...(this.config.maxRepeatedToolCalls !== undefined
        ? { maxRepeatedToolCalls: this.config.maxRepeatedToolCalls }
        : {}),
      ...(this.config.toolTimeoutMs !== undefined
        ? { toolTimeoutMs: this.config.toolTimeoutMs }
        : {}),
      ...(this.config.maxToolOutputChars !== undefined
        ? { maxToolOutputChars: this.config.maxToolOutputChars }
        : {}),
      ...(this.config.workspace !== undefined ? { workspace: this.config.workspace } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      ...(this.config.redactSecrets !== undefined
        ? { redactSecrets: this.config.redactSecrets }
        : {}),
      ...(options?.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
    };

    this.running = true;
    try {
      const result = await runAgentLoop(loopOptions);

      // Transactional commit: persist conversation history only after clean run completion.
      this.context = result.context;
      this.recordUsage(result.usage);

      return result;
    } catch (error: unknown) {
      // History stays rolled back (no orphaned tool calls), while tokens already
      // consumed before the failure or cancellation are still accounted for.
      if (error instanceof AgentError) {
        this.recordUsage(error.details.usage);
      }
      throw error;
    } finally {
      this.running = false;
    }
  }
}
