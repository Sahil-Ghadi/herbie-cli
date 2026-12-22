import type { AssistantMessage, ConversationContext, JsonObject } from "../core/messages.js";

// Model identification

export interface ModelRef {
  readonly provider: string;
  readonly id: string;
}

// Model capabilities

export interface ModelCapabilities {
  readonly streaming: boolean;
  readonly toolCalling: boolean;
  readonly vision: boolean;
  readonly reasoning: boolean;
}

export interface ModelInfo extends ModelRef {
  readonly name: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly capabilities: ModelCapabilities;
}

// Tool definitions exposed to the model

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonObject;
}

// Generation settings

export interface GenerationOptions {
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

// Provider request

export interface ProviderRequest {
  readonly model: ModelRef;
  readonly context: ConversationContext;
  readonly tools?: readonly ToolDefinition[];
  readonly options?: GenerationOptions;
}

// Token usage

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
}

// Response termination

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "unknown";

// Provider response

export interface ProviderResponse {
  readonly model: ModelRef;
  readonly message: AssistantMessage;
  readonly finishReason: FinishReason;
  readonly usage?: TokenUsage;
}

// Streaming events

export type ProviderStreamEvent =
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
      readonly type: "usage";
      readonly usage: TokenUsage;
    }
  | {
      readonly type: "done";
      readonly response: ProviderResponse;
    };

// Universal provider interface

export interface LLMProvider {
  readonly id: string;
  readonly name: string;

  generate(request: ProviderRequest): Promise<ProviderResponse>;
  stream?(request: ProviderRequest): AsyncIterable<ProviderStreamEvent>;
}
