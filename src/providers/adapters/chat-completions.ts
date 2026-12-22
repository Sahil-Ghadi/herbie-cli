import { z } from "zod";
import type {
  AssistantContent,
  AssistantMessage,
  JsonObject,
  JsonValue,
  Message,
  ProviderMetadata,
  ToolResultMessage,
  UserMessage,
} from "../../core/messages.js";
import { ProviderError } from "../errors.js";
import {
  type FetchLike,
  type HttpErrorContext,
  redactCredentials,
  requestJson,
  requestStream,
  sanitizeErrorCause,
  truncatePreview,
} from "../shared/http.js";
import { isJsonValue, parseToolArgumentsFromString } from "../shared/json.js";
import { parseSseDataEvents } from "../shared/streams.js";
import type {
  FinishReason,
  ModelInfo,
  ModelRef,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
  TokenUsage,
  ToolDefinition,
} from "../types.js";

export const chatCompletionToolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal("function"),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string(),
  }),
});

export const chatCompletionAssistantMessageSchema = z.object({
  role: z.literal("assistant"),
  content: z.string().nullable().optional(),
  reasoning: z.string().nullable().optional(),
  reasoning_content: z.string().nullable().optional(),
  reasoning_details: z.unknown().optional(),
  tool_calls: z.array(chatCompletionToolCallSchema).optional(),
});

export const chatCompletionChoiceSchema = z.object({
  index: z.number().int().nonnegative(),
  message: chatCompletionAssistantMessageSchema,
  finish_reason: z.string().nullable().optional(),
});

export const chatCompletionUsageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative().optional(),
  prompt_tokens_details: z
    .object({
      cached_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

export const chatCompletionResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().min(1),
  choices: z.array(chatCompletionChoiceSchema).min(1),
  usage: chatCompletionUsageSchema.optional(),
});

export const chatCompletionErrorResponseSchema = z.object({
  error: z.object({
    message: z.string(),
    type: z.string().optional(),
    code: z.string().nullable().optional(),
  }),
});

export const chatCompletionStreamToolCallDeltaSchema = z.object({
  index: z.number().int().nonnegative(),
  id: z.string().optional(),
  type: z.literal("function").optional(),
  function: z
    .object({
      name: z.string().optional(),
      arguments: z.string().optional(),
    })
    .optional(),
});

export const chatCompletionStreamDeltaSchema = z.object({
  role: z.string().optional(),
  content: z.string().nullable().optional(),
  reasoning: z.string().nullable().optional(),
  reasoning_content: z.string().nullable().optional(),
  reasoning_details: z.unknown().optional(),
  tool_calls: z.array(chatCompletionStreamToolCallDeltaSchema).optional(),
});

export const chatCompletionStreamChoiceSchema = z.object({
  index: z.number().int().nonnegative(),
  delta: chatCompletionStreamDeltaSchema,
  finish_reason: z.string().nullable().optional(),
});

export const chatCompletionStreamChunkSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z.array(chatCompletionStreamChoiceSchema).default([]),
  usage: chatCompletionUsageSchema.nullable().optional(),
  x_groq: z
    .object({
      id: z.string().optional(),
      usage: chatCompletionUsageSchema.optional(),
    })
    .optional(),
});

export type ChatCompletionAssistantPayload = z.infer<typeof chatCompletionAssistantMessageSchema>;
export type ChatCompletionResponsePayload = z.infer<typeof chatCompletionResponseSchema>;
export type ChatCompletionErrorResponse = z.infer<typeof chatCompletionErrorResponseSchema>;

export type ChatCompletionsContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image_url"; readonly image_url: { readonly url: string } };

export interface ChatCompletionsOutgoingToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export type ChatCompletionsOutgoingMessage =
  | {
      readonly role: "system";
      readonly content: string;
    }
  | {
      readonly role: "user";
      readonly content: string | readonly ChatCompletionsContentPart[];
    }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly tool_calls?: readonly ChatCompletionsOutgoingToolCall[];
    }
  | {
      readonly role: "tool";
      readonly tool_call_id: string;
      readonly name: string;
      readonly content: string;
    };

export interface ChatCompletionsOutgoingToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: JsonObject;
  };
}

export interface ChatCompletionsRequestPayload {
  readonly model: string;
  readonly messages: readonly ChatCompletionsOutgoingMessage[];
  readonly stream: false;
  readonly tools?: readonly ChatCompletionsOutgoingToolDefinition[];
  readonly temperature?: number;
  readonly max_tokens?: number;
}

export interface ChatCompletionsResponseHooks {
  readonly extractMessageMetadata?: (
    payload: ChatCompletionResponsePayload,
    headers: Headers,
  ) => ProviderMetadata | undefined;
  readonly extractReasoningMetadata?: (
    message: ChatCompletionAssistantPayload,
    headers: Headers,
  ) => ProviderMetadata | undefined;
}

export interface ChatCompletionsExecuteOptions extends ChatCompletionsResponseHooks {
  readonly providerId: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly request: ProviderRequest;
  readonly modelInfo: ModelInfo;
  readonly timeoutMs: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: FetchLike;
  readonly mapHttpError?: (context: HttpErrorContext) => ProviderError | undefined;
}

export function normalizeHttpBaseUrl(rawUrl: string, providerId: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error: unknown) {
    throw new ProviderError(`${providerId} baseUrl must be a valid HTTP(S) URL.`, {
      provider: providerId,
      code: "invalid_request",
      retryable: false,
      cause: error,
    });
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ProviderError(`${providerId} baseUrl must use http: or https: protocol.`, {
      provider: providerId,
      code: "invalid_request",
      retryable: false,
    });
  }

  return parsed.toString().replace(/\/+$/, "");
}

function mapUserMessage(
  message: UserMessage,
  modelInfo: ModelInfo,
  providerId: string,
): ChatCompletionsOutgoingMessage {
  const hasImages = message.content.some((block) => block.type === "image");

  if (!hasImages) {
    const text = message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");

    return {
      role: "user",
      content: text,
    };
  }

  if (!modelInfo.capabilities.vision) {
    throw new ProviderError(
      `Model "${modelInfo.id}" on provider "${providerId}" does not support image inputs (vision capability is disabled).`,
      {
        provider: providerId,
        code: "unsupported_feature",
        retryable: false,
      },
    );
  }

  const parts: ChatCompletionsContentPart[] = message.content.map((block) => {
    if (block.type === "text") {
      return { type: "text", text: block.text };
    }
    return {
      type: "image_url",
      image_url: {
        url: `data:${block.mimeType};base64,${block.data}`,
      },
    };
  });

  return {
    role: "user",
    content: parts,
  };
}

function mapAssistantMessage(message: AssistantMessage): ChatCompletionsOutgoingMessage {
  const textParts: string[] = [];
  const toolCalls: ChatCompletionsOutgoingToolCall[] = [];

  for (const block of message.content) {
    if (block.type === "text") {
      textParts.push(block.text);
    } else if (block.type === "tool_call") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments:
            block.arguments.status === "parsed"
              ? JSON.stringify(block.arguments.value)
              : block.arguments.raw,
        },
      });
    }
  }

  const content = textParts.length > 0 ? textParts.join("\n") : toolCalls.length > 0 ? null : "";

  return {
    role: "assistant",
    content,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

function mapToolResultMessage(
  message: ToolResultMessage,
  providerId: string,
): ChatCompletionsOutgoingMessage {
  const hasImage = message.content.some((block) => block.type === "image");
  if (hasImage) {
    throw new ProviderError(
      `Chat completions API for provider "${providerId}" does not support image blocks inside tool result messages.`,
      {
        provider: providerId,
        code: "unsupported_feature",
        retryable: false,
      },
    );
  }

  const content = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");

  return {
    role: "tool",
    tool_call_id: message.toolCallId,
    name: message.toolName,
    content,
  };
}

function mapMessage(
  message: Message,
  modelInfo: ModelInfo,
  providerId: string,
): ChatCompletionsOutgoingMessage {
  switch (message.role) {
    case "user":
      return mapUserMessage(message, modelInfo, providerId);
    case "assistant":
      return mapAssistantMessage(message);
    case "tool":
      return mapToolResultMessage(message, providerId);
    default: {
      const exhaustive: never = message;
      return exhaustive;
    }
  }
}

function mapToolDefinition(tool: ToolDefinition): ChatCompletionsOutgoingToolDefinition {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

export function buildChatCompletionsRequest(
  request: ProviderRequest,
  modelInfo: ModelInfo,
  providerId: string,
): ChatCompletionsRequestPayload {
  if (request.model.provider !== providerId) {
    throw new ProviderError(
      `Provider "${providerId}" received request targeting provider "${request.model.provider}".`,
      {
        provider: providerId,
        code: "invalid_request",
        retryable: false,
      },
    );
  }

  if (request.tools && request.tools.length > 0 && !modelInfo.capabilities.toolCalling) {
    throw new ProviderError(
      `Model "${modelInfo.id}" on provider "${providerId}" does not support tool calling.`,
      {
        provider: providerId,
        code: "unsupported_feature",
        retryable: false,
      },
    );
  }

  const messages: ChatCompletionsOutgoingMessage[] = [];
  if (request.context.systemPrompt.trim().length > 0) {
    messages.push({
      role: "system",
      content: request.context.systemPrompt,
    });
  }

  for (const message of request.context.messages) {
    messages.push(mapMessage(message, modelInfo, providerId));
  }

  const tools =
    request.tools && request.tools.length > 0 ? request.tools.map(mapToolDefinition) : undefined;

  return {
    model: modelInfo.id,
    messages,
    stream: false,
    ...(tools !== undefined ? { tools } : {}),
    ...(request.options?.temperature !== undefined
      ? { temperature: request.options.temperature }
      : {}),
    ...(request.options?.maxTokens !== undefined ? { max_tokens: request.options.maxTokens } : {}),
  };
}

function mapFinishReason(
  rawReason: string | null | undefined,
  hasToolCalls: boolean,
): FinishReason {
  switch (rawReason) {
    case "stop":
      return "stop";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return hasToolCalls ? "tool_calls" : "unknown";
  }
}

function defaultReasoningMetadata(
  message: ChatCompletionAssistantPayload,
  providerId: string,
): ProviderMetadata | undefined {
  if (message.reasoning_details !== undefined && isJsonValue(message.reasoning_details)) {
    return {
      provider: providerId,
      data: {
        reasoningDetails: message.reasoning_details,
      },
    };
  }
  return undefined;
}

export function parseChatCompletionsResponse(
  rawData: unknown,
  headers: Headers,
  requestedModel: ModelRef,
  providerId: string,
  hooks: ChatCompletionsResponseHooks = {},
): ProviderResponse {
  const parsed = chatCompletionResponseSchema.safeParse(rawData);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");

    throw new ProviderError(
      `Provider "${providerId}" returned an invalid chat completion response: ${issueSummary}`,
      {
        provider: providerId,
        code: "invalid_response",
        retryable: false,
        cause: parsed.error,
      },
    );
  }

  const payload = parsed.data;
  const choice = payload.choices[0];
  if (!choice) {
    throw new ProviderError(
      `Provider "${providerId}" returned a chat completion response without choices.`,
      {
        provider: providerId,
        code: "invalid_response",
        retryable: false,
      },
    );
  }

  const content: AssistantContent[] = [];

  const reasoningText =
    typeof choice.message.reasoning === "string" && choice.message.reasoning.length > 0
      ? choice.message.reasoning
      : typeof choice.message.reasoning_content === "string" &&
          choice.message.reasoning_content.length > 0
        ? choice.message.reasoning_content
        : undefined;

  const reasoningMetadata =
    hooks.extractReasoningMetadata?.(choice.message, headers) ??
    defaultReasoningMetadata(choice.message, providerId);

  if (reasoningText !== undefined || reasoningMetadata !== undefined) {
    content.push({
      type: "thinking",
      text: reasoningText ?? "",
      ...(reasoningMetadata !== undefined ? { metadata: reasoningMetadata } : {}),
    });
  }

  if (typeof choice.message.content === "string" && choice.message.content.length > 0) {
    content.push({
      type: "text",
      text: choice.message.content,
    });
  }

  const rawToolCalls = choice.message.tool_calls ?? [];
  for (const call of rawToolCalls) {
    content.push({
      type: "tool_call",
      id: call.id,
      name: call.function.name,
      arguments: parseToolArgumentsFromString(call.function.arguments),
    });
  }

  const metadata = hooks.extractMessageMetadata?.(payload, headers);

  const message: AssistantMessage = {
    role: "assistant",
    content,
    ...(metadata !== undefined ? { metadata } : {}),
  };

  const cachedInputTokens = payload.usage?.prompt_tokens_details?.cached_tokens;
  const usage: TokenUsage | undefined = payload.usage
    ? {
        inputTokens: payload.usage.prompt_tokens,
        outputTokens: payload.usage.completion_tokens,
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      }
    : undefined;

  return {
    model: {
      provider: requestedModel.provider,
      id: payload.model,
    },
    message,
    finishReason: mapFinishReason(choice.finish_reason, rawToolCalls.length > 0),
    ...(usage !== undefined ? { usage } : {}),
  };
}

export async function executeChatCompletions(
  options: ChatCompletionsExecuteOptions,
): Promise<ProviderResponse> {
  const payload = buildChatCompletionsRequest(
    options.request,
    options.modelInfo,
    options.providerId,
  );

  const response = await requestJson({
    provider: options.providerId,
    url: `${options.baseUrl}/chat/completions`,
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      ...options.headers,
    },
    body: payload,
    timeoutMs: options.timeoutMs,
    ...(options.request.options?.signal !== undefined
      ? { signal: options.request.options.signal }
      : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    redactSecrets: [options.apiKey],
    ...(options.mapHttpError !== undefined ? { mapHttpError: options.mapHttpError } : {}),
  });

  return parseChatCompletionsResponse(
    response.data,
    response.headers,
    options.request.model,
    options.providerId,
    {
      ...(options.extractMessageMetadata !== undefined
        ? { extractMessageMetadata: options.extractMessageMetadata }
        : {}),
      ...(options.extractReasoningMetadata !== undefined
        ? { extractReasoningMetadata: options.extractReasoningMetadata }
        : {}),
    },
  );
}

export async function* streamChatCompletions(
  options: ChatCompletionsExecuteOptions,
): AsyncIterable<ProviderStreamEvent> {
  const basePayload = buildChatCompletionsRequest(
    options.request,
    options.modelInfo,
    options.providerId,
  );
  const streamPayload = {
    ...basePayload,
    stream: true as const,
    stream_options: { include_usage: true as const },
  };
  const redact = (text: string) => redactCredentials(text, [options.apiKey]);
  const signal = options.request.options?.signal;

  const response = await requestStream({
    provider: options.providerId,
    url: `${options.baseUrl}/chat/completions`,
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      ...options.headers,
      Accept: "text/event-stream",
    },
    body: streamPayload,
    timeoutMs: options.timeoutMs,
    ...(signal !== undefined ? { signal } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    redactSecrets: [options.apiKey],
    ...(options.mapHttpError !== undefined ? { mapHttpError: options.mapHttpError } : {}),
  });

  let sawDone = false;
  let modelId = options.modelInfo.id;
  let responseId: string | undefined;
  let finishReasonRaw: string | undefined;
  let latestUsage: TokenUsage | undefined;
  let latestRawUsage: z.infer<typeof chatCompletionUsageSchema> | undefined;

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const reasoningDetails: JsonValue[] = [];
  const toolCallsByIndex = new Map<number, { id: string; name: string; argumentsRaw: string }>();

  const streamOptions = {
    provider: options.providerId,
    timeoutMs: options.timeoutMs,
    ...(signal !== undefined ? { signal } : {}),
    redactSecrets: [options.apiKey],
    ...(response.dispose !== undefined ? { onDispose: response.dispose } : {}),
  };

  for await (const rawEvent of parseSseDataEvents(response.body, streamOptions)) {
    if (rawEvent.trim() === "[DONE]") {
      sawDone = true;
      break;
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawEvent) as unknown;
    } catch (error: unknown) {
      const preview = redact(truncatePreview(rawEvent));
      throw new ProviderError(
        `Provider "${options.providerId}" returned malformed JSON in SSE stream: ${preview}`,
        {
          provider: options.providerId,
          code: "invalid_response",
          retryable: false,
          cause: sanitizeErrorCause(error, redact),
        },
      );
    }

    const parsed = chatCompletionStreamChunkSchema.safeParse(rawJson);
    if (!parsed.success) {
      const issueSummary = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ");
      throw new ProviderError(
        `Provider "${options.providerId}" returned an invalid chat completion stream chunk: ${issueSummary}`,
        {
          provider: options.providerId,
          code: "invalid_response",
          retryable: false,
          cause: parsed.error,
        },
      );
    }

    const chunk = parsed.data;
    if (chunk.model && chunk.model.trim().length > 0) {
      modelId = chunk.model;
    }
    if (chunk.id && chunk.id.length > 0) {
      responseId = chunk.id;
    } else if (chunk.x_groq?.id && chunk.x_groq.id.length > 0 && responseId === undefined) {
      responseId = chunk.x_groq.id;
    }

    const choice = chunk.choices[0];
    if (choice) {
      const { delta } = choice;

      const reasoningDelta =
        typeof delta.reasoning === "string" && delta.reasoning.length > 0
          ? delta.reasoning
          : typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0
            ? delta.reasoning_content
            : undefined;

      if (reasoningDelta !== undefined) {
        reasoningParts.push(reasoningDelta);
        yield { type: "thinking_delta", delta: reasoningDelta };
      }

      if (delta.reasoning_details !== undefined && isJsonValue(delta.reasoning_details)) {
        if (Array.isArray(delta.reasoning_details)) {
          for (const item of delta.reasoning_details) {
            reasoningDetails.push(item);
          }
        } else {
          reasoningDetails.push(delta.reasoning_details);
        }
      }

      if (typeof delta.content === "string" && delta.content.length > 0) {
        textParts.push(delta.content);
        yield { type: "text_delta", delta: delta.content };
      }

      if (delta.tool_calls && delta.tool_calls.length > 0) {
        for (const tc of delta.tool_calls) {
          const existing = toolCallsByIndex.get(tc.index) ?? {
            id: "",
            name: "",
            argumentsRaw: "",
          };

          const hasId = tc.id !== undefined && tc.id.length > 0;
          const hasName = tc.function?.name !== undefined && tc.function.name.length > 0;
          const hasArgs = tc.function?.arguments !== undefined && tc.function.arguments.length > 0;

          if (hasId && tc.id !== undefined) {
            existing.id = tc.id;
          }
          if (hasName && tc.function?.name !== undefined) {
            existing.name += tc.function.name;
          }
          if (hasArgs && tc.function?.arguments !== undefined) {
            existing.argumentsRaw += tc.function.arguments;
          }

          toolCallsByIndex.set(tc.index, existing);

          yield {
            type: "tool_call_delta",
            index: tc.index,
            ...(hasId && tc.id !== undefined ? { id: tc.id } : {}),
            ...(hasName && tc.function?.name !== undefined ? { name: tc.function.name } : {}),
            ...(hasArgs && tc.function?.arguments !== undefined
              ? { argumentsDelta: tc.function.arguments }
              : {}),
          };
        }
      }

      if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
        finishReasonRaw = choice.finish_reason;
      }
    }

    const rawUsage = chunk.usage ?? chunk.x_groq?.usage ?? undefined;
    if (rawUsage) {
      latestRawUsage = rawUsage;
      const cachedInputTokens = rawUsage.prompt_tokens_details?.cached_tokens;
      latestUsage = {
        inputTokens: rawUsage.prompt_tokens,
        outputTokens: rawUsage.completion_tokens,
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      };
      yield { type: "usage", usage: latestUsage };
    }
  }

  if (signal?.aborted) {
    throw new ProviderError(`${options.providerId} stream was aborted`, {
      provider: options.providerId,
      code: "aborted",
      retryable: false,
      ...(signal.reason !== undefined ? { cause: sanitizeErrorCause(signal.reason, redact) } : {}),
    });
  }

  if (!sawDone && finishReasonRaw === undefined) {
    throw new ProviderError(
      `${options.providerId} stream interrupted before completion (missing finish_reason and [DONE] sentinel).`,
      {
        provider: options.providerId,
        code: "network",
        retryable: true,
      },
    );
  }

  const fullReasoning = reasoningParts.join("");
  const fullText = textParts.join("");
  const sortedToolEntries = [...toolCallsByIndex.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, tc]) => tc.name.trim().length > 0);
  const reconstructedToolCalls = sortedToolEntries.map(([index, tc]) => ({
    id: tc.id.length > 0 ? tc.id : `call_${index}`,
    type: "function" as const,
    function: {
      name: tc.name,
      arguments: tc.argumentsRaw,
    },
  }));

  const syntheticMessage: ChatCompletionAssistantPayload = {
    role: "assistant",
    content: fullText.length > 0 ? fullText : reconstructedToolCalls.length > 0 ? null : "",
    ...(fullReasoning.length > 0 ? { reasoning: fullReasoning } : {}),
    ...(reasoningDetails.length > 0 ? { reasoning_details: reasoningDetails } : {}),
    ...(reconstructedToolCalls.length > 0 ? { tool_calls: reconstructedToolCalls } : {}),
  };

  const reasoningMetadata =
    options.extractReasoningMetadata?.(syntheticMessage, response.headers) ??
    defaultReasoningMetadata(syntheticMessage, options.providerId);

  const content: AssistantContent[] = [];
  if (fullReasoning.length > 0 || reasoningMetadata !== undefined) {
    content.push({
      type: "thinking",
      text: fullReasoning,
      ...(reasoningMetadata !== undefined ? { metadata: reasoningMetadata } : {}),
    });
  }

  if (fullText.length > 0) {
    content.push({
      type: "text",
      text: fullText,
    });
  }

  const isTruncated = finishReasonRaw === "length";
  for (const call of reconstructedToolCalls) {
    const parsedArgs = parseToolArgumentsFromString(call.function.arguments);
    content.push({
      type: "tool_call",
      id: call.id,
      name: call.function.name,
      // Never treat a length-truncated tool call as cleanly parsed/executable.
      arguments:
        isTruncated && parsedArgs.status === "parsed"
          ? {
              status: "invalid",
              raw: call.function.arguments,
              error: "Tool call was truncated by max output token limit (finish_reason=length).",
            }
          : parsedArgs,
    });
  }

  const syntheticPayload: ChatCompletionResponsePayload = {
    ...(responseId !== undefined ? { id: responseId } : {}),
    model: modelId,
    choices: [
      {
        index: 0,
        message: syntheticMessage,
        ...(finishReasonRaw !== undefined ? { finish_reason: finishReasonRaw } : {}),
      },
    ],
    ...(latestRawUsage !== undefined ? { usage: latestRawUsage } : {}),
  };

  const metadata = options.extractMessageMetadata?.(syntheticPayload, response.headers);

  const message: AssistantMessage = {
    role: "assistant",
    content,
    ...(metadata !== undefined ? { metadata } : {}),
  };

  const providerResponse: ProviderResponse = {
    model: {
      provider: options.request.model.provider,
      id: modelId,
    },
    message,
    finishReason: mapFinishReason(finishReasonRaw, reconstructedToolCalls.length > 0),
    ...(latestUsage !== undefined ? { usage: latestUsage } : {}),
  };

  yield { type: "done", response: providerResponse };
}
