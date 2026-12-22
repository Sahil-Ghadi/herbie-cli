import { ProviderError } from "../providers/errors.js";
import { redactCredentials, sanitizeErrorCause } from "../providers/shared/http.js";
import type {
  GenerationOptions,
  LLMProvider,
  ModelRef,
  ProviderRequest,
  ProviderResponse,
  TokenUsage,
} from "../providers/types.js";
import type { ToolLifecycleEvent } from "../tools/events.js";
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_TOOL_TIMEOUT_MS,
  executeToolCall,
  toolExecutionResultToMessage,
} from "../tools/executor.js";
import type { ToolPermissionHandler } from "../tools/permissions.js";
import { ToolRegistry } from "../tools/registry.js";
import { appendMessage } from "./context.js";
import { AgentError } from "./errors.js";
import type { AccumulatedTokenUsage, AgentEvent, AgentRunResult } from "./events.js";
import type { ConversationContext, JsonValue, ToolCall } from "./messages.js";

export const DEFAULT_MAX_ITERATIONS = 8;
export const DEFAULT_MAX_TOOL_CALLS = 16;
export const DEFAULT_MAX_REPEATED_TOOL_CALLS = 3;

const EMPTY_TOOL_REGISTRY = new ToolRegistry();

export interface AgentLoopOptions {
  readonly provider: LLMProvider;
  readonly model: ModelRef;
  readonly context: ConversationContext;
  readonly tools?: ToolRegistry;
  /**
   * Permission handler passed to the tool executor.
   * When omitted, tool execution fails closed (denied).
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
  readonly signal?: AbortSignal;
  readonly redactSecrets?: readonly string[];
  readonly onEvent?: (event: AgentEvent) => void;
}

function assertPositiveInteger(name: string, value: number, context: ConversationContext): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new AgentError(`${name} must be a positive integer (received ${value}).`, {
      code: "invalid_configuration",
      context,
    });
  }
}

function assertPositiveFinite(name: string, value: number, context: ConversationContext): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new AgentError(`${name} must be a positive finite number (received ${value}).`, {
      code: "invalid_configuration",
      context,
    });
  }
}

function canonicalizeJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }

  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalizeJson(item)}`).join(",")}}`;
}

function getToolCallSignature(call: ToolCall): string {
  if (call.arguments.status === "parsed") {
    return `${call.name}:${canonicalizeJson(call.arguments.value)}`;
  }

  return `${call.name}:invalid:${call.arguments.raw}`;
}

function buildGenerationOptions(options: AgentLoopOptions): GenerationOptions | undefined {
  const hasTemperature = options.temperature !== undefined;
  const hasMaxTokens = options.maxTokens !== undefined;
  const hasSignal = options.signal !== undefined;

  if (!hasTemperature && !hasMaxTokens && !hasSignal) {
    return undefined;
  }

  return {
    ...(hasTemperature ? { temperature: options.temperature } : {}),
    ...(hasMaxTokens ? { maxTokens: options.maxTokens } : {}),
    ...(hasSignal ? { signal: options.signal } : {}),
  };
}

function addTokenUsage(
  total: AccumulatedTokenUsage,
  delta: TokenUsage | undefined,
): AccumulatedTokenUsage {
  if (!delta) {
    return total;
  }

  return {
    inputTokens: total.inputTokens + delta.inputTokens,
    outputTokens: total.outputTokens + delta.outputTokens,
    cachedInputTokens: total.cachedInputTokens + (delta.cachedInputTokens ?? 0),
  };
}

function bridgeToolLifecycleEvent(
  event: ToolLifecycleEvent,
  onEvent: ((event: AgentEvent) => void) | undefined,
): void {
  if (!onEvent) {
    return;
  }

  switch (event.type) {
    case "tool_start":
      onEvent({
        type: "tool_start",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        arguments: event.arguments,
      });
      break;
    case "tool_permission_denied":
      onEvent({
        type: "tool_permission_denied",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        reason: event.reason,
      });
      break;
    case "tool_complete":
      onEvent({
        type: "tool_complete",
        result: event.result,
      });
      break;
  }
}

/**
 * Executes a bounded, UI-independent autonomous agentic loop:
 * model call (streaming or non-streaming) -> sequential tool execution ->
 * paired ToolResultMessage injection -> repeat until completion or stop condition.
 */
export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentRunResult> {
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const maxRepeatedToolCalls = options.maxRepeatedToolCalls ?? DEFAULT_MAX_REPEATED_TOOL_CALLS;
  const toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const maxToolOutputChars = options.maxToolOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  assertPositiveInteger("maxIterations", maxIterations, options.context);
  assertPositiveInteger("maxToolCalls", maxToolCalls, options.context);
  assertPositiveInteger("maxRepeatedToolCalls", maxRepeatedToolCalls, options.context);
  if (options.toolTimeoutMs !== undefined) {
    assertPositiveFinite("toolTimeoutMs", options.toolTimeoutMs, options.context);
  }
  if (options.maxToolOutputChars !== undefined) {
    assertPositiveInteger("maxToolOutputChars", options.maxToolOutputChars, options.context);
  }

  let currentContext = options.context;
  let iterations = 0;
  let totalToolCalls = 0;
  let usage: AccumulatedTokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
  };
  const repeatedCallCounts = new Map<string, number>();
  const executedToolCallIds = new Set<string>();
  const redact = (text: string): string => redactCredentials(text, options.redactSecrets);

  const assertNotAborted = (pendingStreamUsage?: TokenUsage): void => {
    if (options.signal?.aborted) {
      const consumedUsage = addTokenUsage(usage, pendingStreamUsage);
      throw new AgentError("Agent execution was cancelled.", {
        code: "aborted",
        recoverable: true,
        iterations,
        totalToolCalls,
        usage: consumedUsage,
        context: currentContext,
        ...(options.signal.reason !== undefined
          ? { cause: sanitizeErrorCause(options.signal.reason, redact) }
          : {}),
      });
    }
  };

  const toolDefs = options.tools?.toProviderDefinitions();
  const generationOptions = buildGenerationOptions(options);
  const toolRegistry = options.tools ?? EMPTY_TOOL_REGISTRY;
  const shouldStream = (options.stream ?? true) && typeof options.provider.stream === "function";

  assertNotAborted();
  options.onEvent?.({ type: "run_start", model: options.model });

  while (true) {
    assertNotAborted();

    if (iterations >= maxIterations) {
      throw new AgentError(`Agent reached maximum iteration limit (${maxIterations}).`, {
        code: "max_iterations",
        recoverable: true,
        iterations,
        totalToolCalls,
        usage,
        context: currentContext,
      });
    }

    iterations += 1;
    options.onEvent?.({ type: "turn_start", iteration: iterations });

    const request: ProviderRequest = {
      model: options.model,
      context: currentContext,
      ...(toolDefs !== undefined && toolDefs.length > 0 ? { tools: toolDefs } : {}),
      ...(generationOptions !== undefined ? { options: generationOptions } : {}),
    };

    let response: ProviderResponse;
    let streamUsage: TokenUsage | undefined;
    let streamed = false;

    try {
      if (shouldStream && options.provider.stream) {
        let doneResponse: ProviderResponse | undefined;
        for await (const event of options.provider.stream(request)) {
          switch (event.type) {
            case "text_delta":
            case "thinking_delta":
            case "tool_call_delta":
              options.onEvent?.(event);
              break;
            case "usage":
              streamUsage = event.usage;
              break;
            case "done":
              doneResponse = event.response;
              break;
          }
          if (doneResponse !== undefined) {
            break;
          }
        }

        if (!doneResponse) {
          assertNotAborted(streamUsage);
          throw new AgentError("Provider stream ended without a completion event.", {
            code: "stream_interrupted",
            recoverable: true,
            iterations,
            totalToolCalls,
            usage: addTokenUsage(usage, streamUsage),
            context: currentContext,
          });
        }

        response = doneResponse;
        streamed = true;
      } else {
        response = await options.provider.generate(request);
        streamed = false;
      }
    } catch (error: unknown) {
      const consumedUsage = addTokenUsage(usage, streamUsage);

      if (error instanceof AgentError) {
        throw error;
      }

      if (error instanceof ProviderError && error.details.code === "aborted") {
        throw new AgentError(redact(error.message), {
          code: "aborted",
          recoverable: true,
          iterations,
          totalToolCalls,
          usage: consumedUsage,
          context: currentContext,
          cause: sanitizeErrorCause(error, redact),
        });
      }

      if (options.signal?.aborted) {
        throw new AgentError("Agent execution was cancelled.", {
          code: "aborted",
          recoverable: true,
          iterations,
          totalToolCalls,
          usage: consumedUsage,
          context: currentContext,
          cause: sanitizeErrorCause(error, redact),
        });
      }

      if (error instanceof ProviderError) {
        throw new AgentError(redact(error.message), {
          code: "provider_error",
          recoverable: error.details.retryable,
          iterations,
          totalToolCalls,
          usage: consumedUsage,
          context: currentContext,
          cause: error,
        });
      }

      const rawDetail = error instanceof Error ? error.message : String(error);
      throw new AgentError(redact(rawDetail), {
        code: "unknown",
        recoverable: false,
        iterations,
        totalToolCalls,
        usage: consumedUsage,
        context: currentContext,
        cause: sanitizeErrorCause(error, redact),
      });
    }

    // Account for tokens consumed by the completed model call even if the run is
    // cancelled immediately after the response arrives.
    usage = addTokenUsage(usage, response.usage ?? streamUsage);
    assertNotAborted();

    const toolCalls = response.message.content.filter(
      (block): block is ToolCall => block.type === "tool_call",
    );

    // Never execute tool calls from truncated or content-filtered responses, and
    // never leave unexecuted tool_call blocks orphaned in reusable conversation history.
    if (response.finishReason === "length" || response.finishReason === "content_filter") {
      const safeContent =
        toolCalls.length > 0
          ? response.message.content.filter((block) => block.type !== "tool_call")
          : response.message.content;

      const safeMessage =
        safeContent.length === response.message.content.length
          ? response.message
          : {
              ...response.message,
              content: safeContent,
            };

      if (safeMessage.content.length > 0) {
        currentContext = appendMessage(currentContext, safeMessage);
      }

      options.onEvent?.({
        type: "assistant_message",
        message: safeMessage,
        streamed,
      });
      options.onEvent?.({ type: "turn_end", iteration: iterations });
      const result: AgentRunResult = {
        context: currentContext,
        finalMessage: safeMessage,
        stopReason: response.finishReason,
        iterations,
        totalToolCalls,
        usage,
      };
      options.onEvent?.({ type: "run_end", result });
      return result;
    }

    currentContext = appendMessage(currentContext, response.message);
    options.onEvent?.({
      type: "assistant_message",
      message: response.message,
      streamed,
    });

    if (toolCalls.length === 0) {
      options.onEvent?.({ type: "turn_end", iteration: iterations });
      const result: AgentRunResult = {
        context: currentContext,
        finalMessage: response.message,
        stopReason: "completed",
        iterations,
        totalToolCalls,
        usage,
      };
      options.onEvent?.({ type: "run_end", result });
      return result;
    }

    // Deduplicate tool calls by non-empty ID so duplicated stream/completion blocks
    // can never execute the same tool call twice.
    const uniqueToolCalls: ToolCall[] = [];
    const seenInTurn = new Set<string>();
    for (const call of toolCalls) {
      const normalizedId = call.id.trim();
      if (normalizedId.length > 0) {
        if (seenInTurn.has(normalizedId) || executedToolCallIds.has(normalizedId)) {
          continue;
        }
        seenInTurn.add(normalizedId);
      }
      uniqueToolCalls.push(call);
    }

    // Execute tool calls sequentially and append paired ToolResultMessage objects.
    for (const call of uniqueToolCalls) {
      assertNotAborted();

      const normalizedId = call.id.trim();
      if (normalizedId.length > 0) {
        executedToolCallIds.add(normalizedId);
      }

      const signature = getToolCallSignature(call);
      const count = (repeatedCallCounts.get(signature) ?? 0) + 1;
      repeatedCallCounts.set(signature, count);

      if (count > maxRepeatedToolCalls) {
        throw new AgentError(
          `Agent stopped due to repeated identical tool call: "${call.name}" (${count} times).`,
          {
            code: "repeated_tool_call",
            recoverable: true,
            iterations,
            totalToolCalls,
            usage,
            context: currentContext,
          },
        );
      }

      if (totalToolCalls >= maxToolCalls) {
        throw new AgentError(`Agent reached maximum tool call limit (${maxToolCalls}).`, {
          code: "max_tool_calls",
          recoverable: true,
          iterations,
          totalToolCalls,
          usage,
          context: currentContext,
        });
      }

      totalToolCalls += 1;

      const result = await executeToolCall(call, {
        registry: toolRegistry,
        ...(options.permissionHandler !== undefined
          ? { permissionHandler: options.permissionHandler }
          : {}),
        timeoutMs: toolTimeoutMs,
        maxOutputChars: maxToolOutputChars,
        ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.redactSecrets !== undefined ? { redactSecrets: options.redactSecrets } : {}),
        onEvent: (event) => bridgeToolLifecycleEvent(event, options.onEvent),
      });

      if (result.errorCode === "aborted" || options.signal?.aborted) {
        assertNotAborted();
      }

      currentContext = appendMessage(currentContext, toolExecutionResultToMessage(result));
    }

    options.onEvent?.({ type: "turn_end", iteration: iterations });
  }
}
