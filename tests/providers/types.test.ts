import { describe, expect, expectTypeOf, it } from "vitest";
import type { ConversationContext } from "../../src/core/messages.js";
import { ProviderError } from "../../src/providers/errors.js";
import type {
  FinishReason,
  GenerationOptions,
  LLMProvider,
  ModelCapabilities,
  ModelInfo,
  ModelRef,
  ProviderRequest,
  ProviderResponse,
  TokenUsage,
  ToolDefinition,
} from "../../src/providers/types.js";

function createBaseContext(): ConversationContext {
  return {
    systemPrompt: "You are Herbie, a coding assistant.",
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "Read package.json and summarize scripts." }],
      },
    ],
  };
}

function describeFinishReason(reason: FinishReason): string {
  switch (reason) {
    case "stop":
      return "completed";
    case "tool_calls":
      return "awaiting_tools";
    case "length":
      return "truncated";
    case "content_filter":
      return "filtered";
    case "unknown":
      return "unknown";
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

describe("provider types", () => {
  it("enforces compile-time contracts and immutability across provider interfaces", () => {
    expectTypeOf<ModelInfo>().toExtend<ModelRef>();
    expectTypeOf<LLMProvider["generate"]>().parameters.toEqualTypeOf<[request: ProviderRequest]>();
    expectTypeOf<LLMProvider["generate"]>().returns.toEqualTypeOf<Promise<ProviderResponse>>();
    expectTypeOf<FinishReason>().toEqualTypeOf<
      "stop" | "tool_calls" | "length" | "content_filter" | "unknown"
    >();
    expectTypeOf<GenerationOptions["signal"]>().toEqualTypeOf<AbortSignal | undefined>();
    expectTypeOf<ProviderResponse["usage"]>().toEqualTypeOf<TokenUsage | undefined>();

    const compileTimeChecks = (
      modelRef: ModelRef,
      modelInfo: ModelInfo,
      capabilities: ModelCapabilities,
      tool: ToolDefinition,
      options: GenerationOptions,
      request: ProviderRequest,
      usage: TokenUsage,
      response: ProviderResponse,
      provider: LLMProvider,
    ) => {
      // @ts-expect-error ModelRef.provider is readonly
      modelRef.provider = "other";
      // @ts-expect-error ModelRef.id is readonly
      modelRef.id = "other-model";
      // @ts-expect-error ModelInfo.name is readonly
      modelInfo.name = "mutated";
      // @ts-expect-error ModelCapabilities.toolCalling is readonly
      capabilities.toolCalling = false;
      // @ts-expect-error ToolDefinition.parameters is readonly
      tool.parameters.type = "array";
      // @ts-expect-error GenerationOptions.temperature is readonly
      options.temperature = 0.5;
      // @ts-expect-error ProviderRequest.tools is readonly
      request.tools?.push(tool);
      // @ts-expect-error TokenUsage.inputTokens is readonly
      usage.inputTokens = 0;
      // @ts-expect-error ProviderResponse.finishReason is readonly
      response.finishReason = "stop";
      // @ts-expect-error LLMProvider.id is readonly
      provider.id = "mutated";

      // @ts-expect-error LLMProvider requires generate()
      const missingGenerate: LLMProvider = {
        id: "broken",
        name: "Broken Provider",
      };

      // @ts-expect-error invalid FinishReason value
      const badFinishReason: FinishReason = "cancelled";

      // @ts-expect-error exactOptionalPropertyTypes disallows explicit undefined on optional usage
      const explicitUndefinedUsage: ProviderResponse = {
        model: modelRef,
        message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
        finishReason: "stop",
        usage: undefined,
      };

      return [missingGenerate, badFinishReason, explicitUndefinedUsage];
    };

    expect(typeof compileTimeChecks).toBe("function");
  });

  it("represents model identification and capabilities with optional token limits", () => {
    const minimalModel: ModelInfo = {
      provider: "mock",
      id: "mock-small",
      name: "Mock Small",
      capabilities: {
        streaming: true,
        toolCalling: false,
        vision: false,
        reasoning: false,
      },
    };

    const fullModel: ModelInfo = {
      provider: "mock",
      id: "mock-pro",
      name: "Mock Pro",
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      capabilities: {
        streaming: true,
        toolCalling: true,
        vision: true,
        reasoning: true,
      },
    };

    const ref: ModelRef = fullModel;
    expect(ref.provider).toBe("mock");
    expect(ref.id).toBe("mock-pro");
    expect(minimalModel.contextWindow).toBeUndefined();
    expect(minimalModel.maxOutputTokens).toBeUndefined();
    expect(fullModel.contextWindow).toBe(200_000);
    expect(fullModel.maxOutputTokens).toBe(16_384);
    expect(fullModel.capabilities).toEqual({
      streaming: true,
      toolCalling: true,
      vision: true,
      reasoning: true,
    });
  });

  it("handles provider requests with tools, generation options, structured assistant messages, and optional usage", async () => {
    const readFileTool: ToolDefinition = {
      name: "read_file",
      description: "Read a UTF-8 file from the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
        },
        required: ["path"],
      },
    };

    let capturedRequest: ProviderRequest | undefined;

    const mockProvider: LLMProvider = {
      id: "mock",
      name: "Mock Provider",
      async generate(request: ProviderRequest): Promise<ProviderResponse> {
        capturedRequest = request;

        if (request.tools && request.tools.length > 0) {
          return {
            model: request.model,
            finishReason: "tool_calls",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", text: "Need to inspect package.json." },
                { type: "text", text: "Reading package.json." },
                {
                  type: "tool_call",
                  id: "call_1",
                  name: "read_file",
                  arguments: { status: "parsed", value: { path: "package.json" } },
                },
              ],
            },
            usage: {
              inputTokens: 120,
              outputTokens: 35,
              cachedInputTokens: 64,
            },
          };
        }

        return {
          model: request.model,
          finishReason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Done without tools." }],
          },
        };
      },
    };

    const toolRequest: ProviderRequest = {
      model: { provider: "mock", id: "mock-pro" },
      context: createBaseContext(),
      tools: [readFileTool],
      options: {
        temperature: 0.2,
        maxTokens: 1024,
      },
    };

    const toolResponse = await mockProvider.generate(toolRequest);

    expect(capturedRequest).toEqual(toolRequest);
    expect(toolResponse.model).toEqual({ provider: "mock", id: "mock-pro" });
    expect(toolResponse.finishReason).toBe("tool_calls");
    expect(describeFinishReason(toolResponse.finishReason)).toBe("awaiting_tools");
    expect(toolResponse.message.content.map((block) => block.type)).toEqual([
      "thinking",
      "text",
      "tool_call",
    ]);
    expect(toolResponse.usage).toEqual({
      inputTokens: 120,
      outputTokens: 35,
      cachedInputTokens: 64,
    });

    // Verify optional usage can be omitted on ProviderResponse.
    const plainResponse = await mockProvider.generate({
      model: { provider: "mock", id: "mock-small" },
      context: createBaseContext(),
    });
    expect(plainResponse.finishReason).toBe("stop");
    expect(plainResponse.usage).toBeUndefined();
    expect("usage" in plainResponse).toBe(false);

    // Exhaustively check all FinishReason values.
    const allReasons: readonly FinishReason[] = [
      "stop",
      "tool_calls",
      "length",
      "content_filter",
      "unknown",
    ];
    expect(allReasons.map(describeFinishReason)).toEqual([
      "completed",
      "awaiting_tools",
      "truncated",
      "filtered",
      "unknown",
    ]);
  });

  it("supports AbortSignal for pre-aborted and in-flight cancellation", async () => {
    const abortAwareProvider: LLMProvider = {
      id: "mock",
      name: "Abort-Aware Mock Provider",
      generate(request: ProviderRequest): Promise<ProviderResponse> {
        const signal = request.options?.signal;

        if (signal?.aborted) {
          return Promise.reject(
            new ProviderError("Request was aborted before execution", {
              provider: "mock",
              code: "aborted",
              retryable: false,
              cause: signal.reason,
            }),
          );
        }

        return new Promise<ProviderResponse>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            reject(
              new ProviderError("Request aborted while in flight", {
                provider: "mock",
                code: "aborted",
                retryable: false,
                cause: signal?.reason,
              }),
            );
          };

          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve({
              model: request.model,
              finishReason: "stop",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Completed" }],
              },
            });
          }, 50);

          signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    // Case 1: Pre-aborted AbortSignal
    const preAbortedController = new AbortController();
    const preAbortReason = new Error("User cancelled early");
    preAbortedController.abort(preAbortReason);

    await expect(
      abortAwareProvider.generate({
        model: { provider: "mock", id: "mock-pro" },
        context: createBaseContext(),
        options: { signal: preAbortedController.signal },
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: {
        provider: "mock",
        code: "aborted",
        retryable: false,
      },
      cause: preAbortReason,
    });

    // Case 2: In-flight abort
    const inFlightController = new AbortController();
    const pendingPromise = abortAwareProvider.generate({
      model: { provider: "mock", id: "mock-pro" },
      context: createBaseContext(),
      options: { signal: inFlightController.signal },
    });

    inFlightController.abort("cancelled_by_user");

    await expect(pendingPromise).rejects.toMatchObject({
      name: "ProviderError",
      details: {
        provider: "mock",
        code: "aborted",
        retryable: false,
      },
      cause: "cancelled_by_user",
    });
  });
});
