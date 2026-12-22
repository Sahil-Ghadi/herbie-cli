import { describe, expect, it } from "vitest";
import {
  executeChatCompletions,
  parseChatCompletionsResponse,
} from "../../src/providers/adapters/chat-completions.js";
import { buildOllamaChatRequest } from "../../src/providers/adapters/ollama-native.js";
import type { ModelInfo } from "../../src/providers/types.js";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Response(JSON.stringify(body), { ...init, headers });
}

describe("shared chat-completions adapter", () => {
  it("supports arbitrary chat-completions providers (e.g., future NVIDIA NIM) without duplicating protocol logic", async () => {
    const nimModel: ModelInfo = {
      provider: "nvidia-nim",
      id: "meta/llama-3.3-70b-instruct",
      name: "NIM Mock Model",
      capabilities: {
        streaming: true,
        toolCalling: true,
        vision: false,
        reasoning: true,
      },
    };

    let capturedUrl: string | URL | undefined;
    let capturedHeaders: Record<string, string> | undefined;

    const response = await executeChatCompletions({
      providerId: "nvidia-nim",
      baseUrl: "https://integrate.api.nvidia.com/v1",
      apiKey: "nvapi-mockKey1234567890",
      modelInfo: nimModel,
      timeoutMs: 10_000,
      headers: { "X-Custom-Provider": "nim" },
      request: {
        model: { provider: "nvidia-nim", id: nimModel.id },
        context: {
          systemPrompt: "Be concise.",
          messages: [{ role: "user", content: [{ type: "text", text: "Hello NIM" }] }],
        },
      },
      fetch: async (url, init) => {
        capturedUrl = url;
        capturedHeaders = init?.headers as Record<string, string>;
        return jsonResponse({
          id: "chatcmpl_nim_1",
          model: nimModel.id,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                reasoning_content: "Thinking through the answer.",
                content: "Hello from NIM.",
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 12,
            completion_tokens: 8,
          },
        });
      },
    });

    expect(capturedUrl).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
    expect(capturedHeaders?.Authorization).toBe("Bearer nvapi-mockKey1234567890");
    expect(capturedHeaders?.["X-Custom-Provider"]).toBe("nim");
    expect(response.model).toEqual({ provider: "nvidia-nim", id: nimModel.id });
    expect(response.finishReason).toBe("stop");
    expect(response.usage).toEqual({ inputTokens: 12, outputTokens: 8 });
    expect(response.message.content).toEqual([
      { type: "thinking", text: "Thinking through the answer." },
      { type: "text", text: "Hello from NIM." },
    ]);
  });

  it("preserves provider-specific reasoning metadata from reasoning_details and custom hooks", () => {
    const rawWithDetails = {
      id: "chatcmpl_reason_1",
      model: "openai/gpt-oss-120b",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            reasoning: "Step-by-step analysis",
            reasoning_details: [{ type: "encrypted", signature: "sig_opaque_123" }],
            content: "Final answer.",
          },
          finish_reason: "stop",
        },
      ],
    };

    const defaultParsed = parseChatCompletionsResponse(
      rawWithDetails,
      new Headers(),
      { provider: "groq", id: "openai/gpt-oss-120b" },
      "groq",
    );

    expect(defaultParsed.message.content).toEqual([
      {
        type: "thinking",
        text: "Step-by-step analysis",
        metadata: {
          provider: "groq",
          data: {
            reasoningDetails: [{ type: "encrypted", signature: "sig_opaque_123" }],
          },
        },
      },
      { type: "text", text: "Final answer." },
    ]);

    const hookParsed = parseChatCompletionsResponse(
      rawWithDetails,
      new Headers({ "x-reasoning-mode": "high" }),
      { provider: "groq", id: "openai/gpt-oss-120b" },
      "groq",
      {
        extractReasoningMetadata: (_msg, headers) => ({
          provider: "groq",
          data: { reasoningMode: headers.get("x-reasoning-mode") ?? "default" },
        }),
      },
    );

    expect(hookParsed.message.content[0]).toEqual({
      type: "thinking",
      text: "Step-by-step analysis",
      metadata: {
        provider: "groq",
        data: { reasoningMode: "high" },
      },
    });
  });

  it("prevents foreign provider thinking metadata from leaking into Ollama native requests", () => {
    const payload = buildOllamaChatRequest({
      model: { provider: "ollama", id: "qwen3:8b" },
      context: {
        systemPrompt: "",
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "thinking",
                text: "Groq-specific encrypted thought",
                metadata: {
                  provider: "groq",
                  data: { signature: "groq_only_sig" },
                },
              },
              {
                type: "thinking",
                text: "Local Ollama thought",
                metadata: {
                  provider: "ollama",
                  data: { step: 1 },
                },
              },
              { type: "text", text: "Answer." },
            ],
          },
        ],
      },
    });

    expect(payload.messages).toEqual([
      {
        role: "assistant",
        content: "Answer.",
        thinking: "Local Ollama thought",
      },
    ]);
  });
});
