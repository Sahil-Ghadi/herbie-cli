import { z } from "zod";
import type {
  AssistantContent,
  AssistantMessage,
  JsonObject,
  Message,
  ToolResultMessage,
  UserMessage,
} from "../../core/messages.js";
import { ProviderError } from "../errors.js";
import {
  extractJsonErrorMessage,
  type FetchLike,
  type HttpErrorContext,
  redactCredentials,
  requestJson,
  requestStream,
  sanitizeErrorCause,
  truncatePreview,
} from "../shared/http.js";
import { parseToolArgumentsFromUnknown } from "../shared/json.js";
import { parseNdjsonLines } from "../shared/streams.js";
import type {
  FinishReason,
  ModelCapabilities,
  ModelInfo,
  ModelRef,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
  TokenUsage,
  ToolDefinition,
} from "../types.js";

export const OLLAMA_PROVIDER_ID = "ollama";
export const OLLAMA_DEFAULT_BASE_URL = "http://localhost:11434";

const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isOllamaCloudModelId(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return (
    normalized.endsWith(":cloud") || normalized.endsWith("-cloud") || normalized.includes(":cloud-")
  );
}

export function assertLocalOllamaBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error: unknown) {
    throw new ProviderError("Ollama baseUrl must be a valid local HTTP URL.", {
      provider: OLLAMA_PROVIDER_ID,
      code: "invalid_request",
      retryable: false,
      cause: error,
    });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProviderError("Ollama baseUrl must use http: or https: protocol.", {
      provider: OLLAMA_PROVIDER_ID,
      code: "invalid_request",
      retryable: false,
    });
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!LOCAL_HOSTNAMES.has(hostname)) {
    throw new ProviderError(
      `Ollama provider is restricted to local inference (localhost, 127.0.0.1, ::1). Remote host "${parsed.hostname}" is not allowed under Herbie's free-only policy.`,
      {
        provider: OLLAMA_PROVIDER_ID,
        code: "unsupported_feature",
        retryable: false,
      },
    );
  }

  return parsed.toString().replace(/\/+$/, "");
}

export const ollamaModelDetailsSchema = z.object({
  parent_model: z.string().optional(),
  format: z.string().optional(),
  family: z.string().optional(),
  families: z.array(z.string()).nullable().optional(),
  parameter_size: z.string().optional(),
  quantization_level: z.string().optional(),
});

export const ollamaTagEntrySchema = z.object({
  name: z.string().min(1),
  model: z.string().optional(),
  modified_at: z.string().optional(),
  size: z.number().nonnegative().optional(),
  digest: z.string().optional(),
  remote_host: z.string().optional(),
  remote_model: z.string().optional(),
  details: ollamaModelDetailsSchema.optional(),
});

export const ollamaTagsResponseSchema = z.object({
  models: z.array(ollamaTagEntrySchema),
});

export const ollamaShowResponseSchema = z.object({
  capabilities: z.array(z.string()).optional(),
  model_info: z.record(z.string(), z.unknown()).optional(),
});

export const ollamaToolCallSchema = z.object({
  id: z.string().optional(),
  type: z.literal("function").optional(),
  function: z.object({
    index: z.number().int().nonnegative().optional(),
    name: z.string().min(1),
    arguments: z.unknown(),
  }),
});

export const ollamaChatMessageSchema = z.object({
  role: z.literal("assistant"),
  content: z.string().optional().default(""),
  thinking: z.string().optional(),
  tool_calls: z.array(ollamaToolCallSchema).optional(),
});

export const ollamaChatResponseSchema = z.object({
  model: z.string().min(1),
  created_at: z.string().optional(),
  message: ollamaChatMessageSchema,
  done: z.boolean(),
  done_reason: z.string().optional(),
  prompt_eval_count: z.number().int().nonnegative().optional(),
  eval_count: z.number().int().nonnegative().optional(),
});

export const ollamaErrorResponseSchema = z.object({
  error: z.string(),
});

export const ollamaStreamErrorOrChunkSchema = z.union([
  ollamaErrorResponseSchema,
  ollamaChatResponseSchema,
]);

export type OllamaTagsResponse = z.infer<typeof ollamaTagsResponseSchema>;
export type OllamaShowResponse = z.infer<typeof ollamaShowResponseSchema>;
export type OllamaChatResponse = z.infer<typeof ollamaChatResponseSchema>;

export interface OllamaOutgoingToolCall {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: JsonObject;
  };
}

export type OllamaOutgoingMessage =
  | {
      readonly role: "system";
      readonly content: string;
    }
  | {
      readonly role: "user";
      readonly content: string;
      readonly images?: readonly string[];
    }
  | {
      readonly role: "assistant";
      readonly content: string;
      readonly thinking?: string;
      readonly tool_calls?: readonly OllamaOutgoingToolCall[];
    }
  | {
      readonly role: "tool";
      readonly tool_name: string;
      readonly content: string;
    };

export interface OllamaOutgoingToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: JsonObject;
  };
}

export interface OllamaGenerationOptionsPayload {
  readonly temperature?: number;
  readonly num_predict?: number;
}

export interface OllamaChatRequestPayload {
  readonly model: string;
  readonly messages: readonly OllamaOutgoingMessage[];
  readonly stream: false;
  readonly tools?: readonly OllamaOutgoingToolDefinition[];
  readonly options?: OllamaGenerationOptionsPayload;
}

function mapUserMessage(
  message: UserMessage,
  modelId: string,
  capabilities?: ModelCapabilities,
): OllamaOutgoingMessage {
  const textParts: string[] = [];
  const images: string[] = [];

  for (const block of message.content) {
    if (block.type === "text") {
      textParts.push(block.text);
    } else if (block.type === "image") {
      images.push(block.data);
    }
  }

  if (images.length > 0 && capabilities !== undefined && !capabilities.vision) {
    throw new ProviderError(
      `Ollama model "${modelId}" does not support image inputs (vision capability is disabled).`,
      {
        provider: OLLAMA_PROVIDER_ID,
        code: "unsupported_feature",
        retryable: false,
      },
    );
  }

  return {
    role: "user",
    content: textParts.join("\n"),
    ...(images.length > 0 ? { images } : {}),
  };
}

function mapAssistantMessage(message: AssistantMessage): OllamaOutgoingMessage {
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: OllamaOutgoingToolCall[] = [];

  for (const block of message.content) {
    if (block.type === "text") {
      textParts.push(block.text);
    } else if (block.type === "thinking") {
      // Only forward Ollama-compatible or provider-agnostic thinking text.
      if (
        block.text.length > 0 &&
        (block.metadata === undefined || block.metadata.provider === OLLAMA_PROVIDER_ID)
      ) {
        thinkingParts.push(block.text);
      }
    } else if (block.type === "tool_call") {
      toolCalls.push({
        type: "function",
        function: {
          name: block.name,
          arguments: block.arguments.status === "parsed" ? block.arguments.value : {},
        },
      });
    }
  }

  return {
    role: "assistant",
    content: textParts.join("\n"),
    ...(thinkingParts.length > 0 ? { thinking: thinkingParts.join("\n") } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

function mapToolResultMessage(message: ToolResultMessage): OllamaOutgoingMessage {
  const hasImage = message.content.some((block) => block.type === "image");
  if (hasImage) {
    throw new ProviderError(
      "Ollama native /api/chat tool messages do not support image blocks inside tool results.",
      {
        provider: OLLAMA_PROVIDER_ID,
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
    tool_name: message.toolName,
    content,
  };
}

function mapMessage(
  message: Message,
  modelId: string,
  capabilities?: ModelCapabilities,
): OllamaOutgoingMessage {
  switch (message.role) {
    case "user":
      return mapUserMessage(message, modelId, capabilities);
    case "assistant":
      return mapAssistantMessage(message);
    case "tool":
      return mapToolResultMessage(message);
    default: {
      const exhaustive: never = message;
      return exhaustive;
    }
  }
}

function mapToolDefinition(tool: ToolDefinition): OllamaOutgoingToolDefinition {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

export function buildOllamaChatRequest(
  request: ProviderRequest,
  capabilities?: ModelCapabilities,
): OllamaChatRequestPayload {
  if (request.model.provider !== OLLAMA_PROVIDER_ID) {
    throw new ProviderError(
      `Ollama provider received request targeting provider "${request.model.provider}".`,
      {
        provider: OLLAMA_PROVIDER_ID,
        code: "invalid_request",
        retryable: false,
      },
    );
  }

  const modelId = request.model.id.trim();
  if (!modelId) {
    throw new ProviderError("Ollama model ID cannot be empty.", {
      provider: OLLAMA_PROVIDER_ID,
      code: "invalid_request",
      retryable: false,
    });
  }

  if (isOllamaCloudModelId(modelId)) {
    throw new ProviderError(
      `Ollama cloud model "${modelId}" is not allowed. Herbie restricts Ollama to local models only.`,
      {
        provider: OLLAMA_PROVIDER_ID,
        code: "unsupported_feature",
        retryable: false,
      },
    );
  }

  if (
    request.tools &&
    request.tools.length > 0 &&
    capabilities !== undefined &&
    !capabilities.toolCalling
  ) {
    throw new ProviderError(`Ollama model "${modelId}" does not support tool calling.`, {
      provider: OLLAMA_PROVIDER_ID,
      code: "unsupported_feature",
      retryable: false,
    });
  }

  const messages: OllamaOutgoingMessage[] = [];
  if (request.context.systemPrompt.trim().length > 0) {
    messages.push({
      role: "system",
      content: request.context.systemPrompt,
    });
  }

  for (const message of request.context.messages) {
    messages.push(mapMessage(message, modelId, capabilities));
  }

  const tools =
    request.tools && request.tools.length > 0 ? request.tools.map(mapToolDefinition) : undefined;

  const optionsPayload: OllamaGenerationOptionsPayload | undefined =
    request.options?.temperature !== undefined || request.options?.maxTokens !== undefined
      ? {
          ...(request.options.temperature !== undefined
            ? { temperature: request.options.temperature }
            : {}),
          ...(request.options.maxTokens !== undefined
            ? { num_predict: request.options.maxTokens }
            : {}),
        }
      : undefined;

  return {
    model: modelId,
    messages,
    stream: false,
    ...(tools !== undefined ? { tools } : {}),
    ...(optionsPayload !== undefined ? { options: optionsPayload } : {}),
  };
}

function mapFinishReason(doneReason: string | undefined, hasToolCalls: boolean): FinishReason {
  if (doneReason === "length") {
    return "length";
  }

  if (hasToolCalls) {
    return "tool_calls";
  }

  switch (doneReason) {
    case "stop":
      return "stop";
    default:
      return "unknown";
  }
}

export function parseOllamaChatResponse(
  rawData: unknown,
  requestedModel: ModelRef,
): ProviderResponse {
  const parsed = ollamaChatResponseSchema.safeParse(rawData);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");

    throw new ProviderError(`Ollama returned an invalid /api/chat response: ${issueSummary}`, {
      provider: OLLAMA_PROVIDER_ID,
      code: "invalid_response",
      retryable: false,
      cause: parsed.error,
    });
  }

  const payload = parsed.data;
  const content: AssistantContent[] = [];

  if (typeof payload.message.thinking === "string" && payload.message.thinking.length > 0) {
    content.push({
      type: "thinking",
      text: payload.message.thinking,
    });
  }

  if (payload.message.content.length > 0) {
    content.push({
      type: "text",
      text: payload.message.content,
    });
  }

  const rawToolCalls = payload.message.tool_calls ?? [];
  for (const [index, call] of rawToolCalls.entries()) {
    const callId = call.id && call.id.trim().length > 0 ? call.id : `ollama_call_${index}`;
    content.push({
      type: "tool_call",
      id: callId,
      name: call.function.name,
      arguments: parseToolArgumentsFromUnknown(call.function.arguments),
    });
  }

  const message: AssistantMessage = {
    role: "assistant",
    content,
  };

  const usage: TokenUsage | undefined =
    payload.prompt_eval_count !== undefined || payload.eval_count !== undefined
      ? {
          inputTokens: payload.prompt_eval_count ?? 0,
          outputTokens: payload.eval_count ?? 0,
        }
      : undefined;

  return {
    model: {
      provider: requestedModel.provider,
      id: payload.model,
    },
    message,
    finishReason: mapFinishReason(payload.done_reason, rawToolCalls.length > 0),
    ...(usage !== undefined ? { usage } : {}),
  };
}

export function parseOllamaTagsResponse(rawData: unknown): readonly ModelInfo[] {
  const parsed = ollamaTagsResponseSchema.safeParse(rawData);
  if (!parsed.success) {
    const issueSummary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");

    throw new ProviderError(`Ollama returned an invalid /api/tags response: ${issueSummary}`, {
      provider: OLLAMA_PROVIDER_ID,
      code: "invalid_response",
      retryable: false,
      cause: parsed.error,
    });
  }

  const models: ModelInfo[] = [];
  for (const entry of parsed.data.models) {
    // Restrict discovery strictly to locally installed models (skip remote/cloud entries).
    if (entry.remote_host || entry.remote_model || isOllamaCloudModelId(entry.name)) {
      continue;
    }

    models.push({
      provider: OLLAMA_PROVIDER_ID,
      id: entry.name,
      name: entry.name,
      capabilities: {
        streaming: true,
        toolCalling: false,
        vision: false,
        reasoning: false,
      },
    });
  }

  return models;
}

export function parseOllamaShowCapabilities(rawData: unknown): ModelCapabilities {
  const parsed = ollamaShowResponseSchema.safeParse(rawData);
  if (!parsed.success) {
    throw new ProviderError("Ollama returned an invalid /api/show response.", {
      provider: OLLAMA_PROVIDER_ID,
      code: "invalid_response",
      retryable: false,
      cause: parsed.error,
    });
  }

  const capabilitySet = new Set((parsed.data.capabilities ?? []).map((cap) => cap.toLowerCase()));

  return {
    streaming: true,
    toolCalling: capabilitySet.has("tools"),
    vision: capabilitySet.has("vision"),
    reasoning: capabilitySet.has("thinking"),
  };
}

export function mapOllamaHttpError(
  context: HttpErrorContext,
  requestedModelId?: string,
): ProviderError | undefined {
  const parsedError = ollamaErrorResponseSchema.safeParse(context.data);
  const rawMessage = parsedError.success
    ? parsedError.data.error
    : extractJsonErrorMessage(context.data);
  const sanitizedDetail = rawMessage ? context.redact(rawMessage) : undefined;
  const lowerDetail = (sanitizedDetail ?? "").toLowerCase();

  if (
    context.status === 404 ||
    (lowerDetail.includes("model") && lowerDetail.includes("not found"))
  ) {
    const modelHint = requestedModelId
      ? ` Run "ollama list" to check installed models or "ollama pull ${requestedModelId}" to download it locally.`
      : ' Run "ollama list" to check installed local models.';
    const detailPart = sanitizedDetail ? `: ${sanitizedDetail}` : "";

    return new ProviderError(`Ollama local model not found${detailPart}.${modelHint}`, {
      provider: OLLAMA_PROVIDER_ID,
      code: "model_not_found",
      retryable: false,
      statusCode: context.status,
    });
  }

  if (
    context.status === 400 &&
    (lowerDetail.includes("does not support tools") ||
      lowerDetail.includes("does not support thinking") ||
      lowerDetail.includes("does not support vision") ||
      lowerDetail.includes("does not support images") ||
      lowerDetail.includes("does not support"))
  ) {
    return new ProviderError(
      `Ollama model capability unsupported (HTTP 400)${sanitizedDetail ? `: ${sanitizedDetail}` : ""}`,
      {
        provider: OLLAMA_PROVIDER_ID,
        code: "unsupported_feature",
        retryable: false,
        statusCode: 400,
      },
    );
  }

  if (
    context.status === 400 &&
    (lowerDetail.includes("context length") || lowerDetail.includes("too many tokens"))
  ) {
    return new ProviderError(
      `Ollama context length exceeded (HTTP 400)${sanitizedDetail ? `: ${sanitizedDetail}` : ""}`,
      {
        provider: OLLAMA_PROVIDER_ID,
        code: "context_length",
        retryable: false,
        statusCode: 400,
      },
    );
  }

  return undefined;
}

export interface OllamaTransportOptions {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly fetch?: FetchLike;
}

export async function executeOllamaChat(
  request: ProviderRequest,
  transport: OllamaTransportOptions,
  capabilities?: ModelCapabilities,
): Promise<ProviderResponse> {
  const payload = buildOllamaChatRequest(request, capabilities);

  const response = await requestJson({
    provider: OLLAMA_PROVIDER_ID,
    url: `${transport.baseUrl}/api/chat`,
    method: "POST",
    body: payload,
    timeoutMs: transport.timeoutMs,
    ...(transport.signal !== undefined ? { signal: transport.signal } : {}),
    ...(transport.fetch !== undefined ? { fetch: transport.fetch } : {}),
    mapHttpError: (ctx) => mapOllamaHttpError(ctx, payload.model),
  });

  return parseOllamaChatResponse(response.data, request.model);
}

export async function* streamOllamaChat(
  request: ProviderRequest,
  transport: OllamaTransportOptions,
  capabilities?: ModelCapabilities,
): AsyncIterable<ProviderStreamEvent> {
  const basePayload = buildOllamaChatRequest(request, capabilities);
  const streamPayload = {
    ...basePayload,
    stream: true as const,
  };

  const response = await requestStream({
    provider: OLLAMA_PROVIDER_ID,
    url: `${transport.baseUrl}/api/chat`,
    method: "POST",
    headers: {
      Accept: "application/x-ndjson",
    },
    body: streamPayload,
    timeoutMs: transport.timeoutMs,
    ...(transport.signal !== undefined ? { signal: transport.signal } : {}),
    ...(transport.fetch !== undefined ? { fetch: transport.fetch } : {}),
    mapHttpError: (ctx) => mapOllamaHttpError(ctx, basePayload.model),
  });

  let sawDone = false;
  let modelId = basePayload.model;
  const thinkingParts: string[] = [];
  const textParts: string[] = [];
  const toolCalls: {
    readonly id: string;
    readonly name: string;
    readonly rawArguments: unknown;
  }[] = [];

  const streamOptions = {
    provider: OLLAMA_PROVIDER_ID,
    timeoutMs: transport.timeoutMs,
    ...(transport.signal !== undefined ? { signal: transport.signal } : {}),
    ...(response.dispose !== undefined ? { onDispose: response.dispose } : {}),
  };

  for await (const line of parseNdjsonLines(response.body, streamOptions)) {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(line) as unknown;
    } catch (error: unknown) {
      const preview = redactCredentials(truncatePreview(line));
      throw new ProviderError(`Ollama returned malformed JSON in NDJSON stream: ${preview}`, {
        provider: OLLAMA_PROVIDER_ID,
        code: "invalid_response",
        retryable: false,
        cause: sanitizeErrorCause(error, redactCredentials),
      });
    }

    const parsed = ollamaStreamErrorOrChunkSchema.safeParse(rawJson);
    if (!parsed.success) {
      const issueSummary = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ");
      throw new ProviderError(
        `Ollama returned an invalid /api/chat stream chunk: ${issueSummary}`,
        {
          provider: OLLAMA_PROVIDER_ID,
          code: "invalid_response",
          retryable: false,
          cause: parsed.error,
        },
      );
    }

    if ("error" in parsed.data) {
      const errorDetail = redactCredentials(parsed.data.error);
      const mapped = mapOllamaHttpError(
        {
          provider: OLLAMA_PROVIDER_ID,
          url: `${transport.baseUrl}/api/chat`,
          status: 400,
          headers: response.headers,
          bodyText: line,
          data: parsed.data,
          redact: redactCredentials,
        },
        basePayload.model,
      );
      throw (
        mapped ??
        new ProviderError(`Ollama stream error: ${errorDetail}`, {
          provider: OLLAMA_PROVIDER_ID,
          code: "server_error",
          retryable: false,
        })
      );
    }

    const chunk = parsed.data;
    modelId = chunk.model;

    if (typeof chunk.message.thinking === "string" && chunk.message.thinking.length > 0) {
      thinkingParts.push(chunk.message.thinking);
      yield { type: "thinking_delta", delta: chunk.message.thinking };
    }

    if (chunk.message.content.length > 0) {
      textParts.push(chunk.message.content);
      yield { type: "text_delta", delta: chunk.message.content };
    }

    if (chunk.message.tool_calls && chunk.message.tool_calls.length > 0) {
      for (const call of chunk.message.tool_calls) {
        const index = toolCalls.length;
        const callId = call.id && call.id.trim().length > 0 ? call.id : `ollama_call_${index}`;
        toolCalls.push({
          id: callId,
          name: call.function.name,
          rawArguments: call.function.arguments,
        });

        let argumentsDelta: string | undefined;
        if (typeof call.function.arguments === "string") {
          argumentsDelta = call.function.arguments;
        } else if (call.function.arguments !== undefined) {
          try {
            argumentsDelta = JSON.stringify(call.function.arguments);
          } catch {
            argumentsDelta = String(call.function.arguments);
          }
        }

        yield {
          type: "tool_call_delta",
          index,
          id: callId,
          name: call.function.name,
          ...(argumentsDelta !== undefined && argumentsDelta.length > 0 ? { argumentsDelta } : {}),
        };
      }
    }

    if (chunk.done) {
      const usage: TokenUsage | undefined =
        chunk.prompt_eval_count !== undefined || chunk.eval_count !== undefined
          ? {
              inputTokens: chunk.prompt_eval_count ?? 0,
              outputTokens: chunk.eval_count ?? 0,
            }
          : undefined;

      if (usage !== undefined) {
        yield { type: "usage", usage };
      }

      const content: AssistantContent[] = [];
      const fullThinking = thinkingParts.join("");
      const fullText = textParts.join("");

      if (fullThinking.length > 0) {
        content.push({
          type: "thinking",
          text: fullThinking,
        });
      }

      if (fullText.length > 0) {
        content.push({
          type: "text",
          text: fullText,
        });
      }

      const isTruncated = chunk.done_reason === "length";
      for (const call of toolCalls) {
        const parsedArgs = parseToolArgumentsFromUnknown(call.rawArguments);
        content.push({
          type: "tool_call",
          id: call.id,
          name: call.name,
          arguments:
            isTruncated && parsedArgs.status === "parsed"
              ? {
                  status: "invalid",
                  raw: JSON.stringify(parsedArgs.value),
                  error: "Tool call was truncated by max output token limit (done_reason=length).",
                }
              : parsedArgs,
        });
      }

      const message: AssistantMessage = {
        role: "assistant",
        content,
      };

      yield {
        type: "done",
        response: {
          model: {
            provider: request.model.provider,
            id: modelId,
          },
          message,
          finishReason: mapFinishReason(chunk.done_reason, toolCalls.length > 0),
          ...(usage !== undefined ? { usage } : {}),
        },
      };

      sawDone = true;
      break;
    }
  }

  if (transport.signal?.aborted) {
    throw new ProviderError("Ollama stream was aborted", {
      provider: OLLAMA_PROVIDER_ID,
      code: "aborted",
      retryable: false,
      ...(transport.signal.reason !== undefined
        ? { cause: sanitizeErrorCause(transport.signal.reason, redactCredentials) }
        : {}),
    });
  }

  if (!sawDone) {
    throw new ProviderError("Ollama stream ended unexpectedly before completion.", {
      provider: OLLAMA_PROVIDER_ID,
      code: "network",
      retryable: true,
    });
  }
}

export async function fetchOllamaLocalModels(
  transport: OllamaTransportOptions,
): Promise<readonly ModelInfo[]> {
  const response = await requestJson({
    provider: OLLAMA_PROVIDER_ID,
    url: `${transport.baseUrl}/api/tags`,
    method: "GET",
    timeoutMs: transport.timeoutMs,
    ...(transport.signal !== undefined ? { signal: transport.signal } : {}),
    ...(transport.fetch !== undefined ? { fetch: transport.fetch } : {}),
    mapHttpError: (ctx) => mapOllamaHttpError(ctx),
  });

  return parseOllamaTagsResponse(response.data);
}

export async function fetchOllamaModelCapabilities(
  modelId: string,
  transport: OllamaTransportOptions,
): Promise<ModelCapabilities> {
  const trimmed = modelId.trim();
  if (!trimmed) {
    throw new ProviderError("Ollama model ID cannot be empty.", {
      provider: OLLAMA_PROVIDER_ID,
      code: "invalid_request",
      retryable: false,
    });
  }

  if (isOllamaCloudModelId(trimmed)) {
    throw new ProviderError(
      `Ollama cloud model "${trimmed}" is not allowed. Herbie restricts Ollama to local models only.`,
      {
        provider: OLLAMA_PROVIDER_ID,
        code: "unsupported_feature",
        retryable: false,
      },
    );
  }

  const response = await requestJson({
    provider: OLLAMA_PROVIDER_ID,
    url: `${transport.baseUrl}/api/show`,
    method: "POST",
    body: { model: trimmed },
    timeoutMs: transport.timeoutMs,
    ...(transport.signal !== undefined ? { signal: transport.signal } : {}),
    ...(transport.fetch !== undefined ? { fetch: transport.fetch } : {}),
    mapHttpError: (ctx) => mapOllamaHttpError(ctx, trimmed),
  });

  return parseOllamaShowCapabilities(response.data);
}
