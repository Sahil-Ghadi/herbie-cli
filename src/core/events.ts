import type { ModelRef } from "../providers/types.js";
import type { ToolExecutionResult } from "../tools/types.js";
import type { AssistantMessage, ConversationContext, JsonObject } from "./messages.js";

export interface AccumulatedTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
}

export type AgentStopReason = "completed" | "length" | "content_filter";

export interface AgentRunResult {
  readonly context: ConversationContext;
  readonly finalMessage: AssistantMessage;
  readonly stopReason: AgentStopReason;
  readonly iterations: number;
  readonly totalToolCalls: number;
  readonly usage: AccumulatedTokenUsage;
}

export type AgentEvent =
  | {
      readonly type: "run_start";
      readonly model: ModelRef;
    }
  | {
      readonly type: "turn_start";
      readonly iteration: number;
    }
  | {
      readonly type: "text_delta";
      readonly delta: string;
    }
  | {
      readonly type: "thinking_delta";
      readonly delta: string;
    }
  | {
      readonly type: "tool_call_delta";
      readonly index: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta?: string;
    }
  | {
      readonly type: "assistant_message";
      readonly message: AssistantMessage;
      readonly streamed: boolean;
    }
  | {
      readonly type: "tool_start";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly arguments: JsonObject;
    }
  | {
      readonly type: "tool_permission_denied";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly reason: string;
    }
  | {
      readonly type: "tool_complete";
      readonly result: ToolExecutionResult;
    }
  | {
      readonly type: "turn_end";
      readonly iteration: number;
    }
  | {
      readonly type: "run_end";
      readonly result: AgentRunResult;
    };
