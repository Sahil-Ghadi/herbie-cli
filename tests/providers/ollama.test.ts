import { describe, expect, it } from "vitest";
import type { ConversationContext } from "../../src/core/messages.js";
import { ProviderError } from "../../src/providers/errors.js";
import { GroqProvider } from "../../src/providers/groq.js";
import {
  OLLAMA_DEFAULT_BASE_URL,
  OLLAMA_PROVIDER_ID,
  OllamaProvider,
} from "../../src/providers/ollama.js";
import { ProviderRegistry } from "../../src/providers/registry.js";
import type { FetchLike } from "../../src/providers/shared/http.js";
import type { ProviderRequest, ToolDefinition } from "../../src/providers/types.js";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Response(JSON.stringify(body), { ...init, headers });
}

const sampleTools: readonly ToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a workspace file",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
      },
      required: ["path"],
    },
  },
];

function createConversation(): ConversationContext {
  return {
    systemPrompt: "You are Herbie running locally via Ollama.",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect this file and image." },
          { type: "image", mimeType: "image/png", data: "iVBORw==" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "I will read package.json." },
          { type: "text", text: "Checking package.json..." },
          {
            type: "tool_call",
            id: "ollama_call_0",
            name: "read_file",
            arguments: { status: "parsed", value: { path: "package.json" } },
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "ollama_call_0",
        toolName: "read_file",
        content: [{ type: "text", text: '{"name":"herbie-cli"}' }],
        isError: false,
      },
    ],
  };
}

describe("OllamaProvider", () => {
  it("defaults to http://localhost:11434 and rejects remote non-loopback hosts", () => {
    const defaultProvider = new OllamaProvider();
    expect(defaultProvider.id).toBe(OLLAMA_PROVIDER_ID);
    expect(defaultProvider.baseUrl).toBe(OLLAMA_DEFAULT_BASE_URL);

    expect(new OllamaProvider({ baseUrl: "http://127.0.0.1:11434/" }).baseUrl).toBe(
      "http://127.0.0.1:11434",
    );
    expect(new OllamaProvider({ baseUrl: "http://[::1]:11434" }).baseUrl).toBe(
      "http://[::1]:11434",
    );

    expect(() => new OllamaProvider({ baseUrl: "https://ollama.com" })).toThrowError(
      /restricted to local inference/i,
    );
    expect(() => new OllamaProvider({ baseUrl: "http://192.168.1.25:11434" })).toThrowError(
      ProviderError,
    );
    expect(() => new OllamaProvider({ baseUrl: "not-a-url" })).toThrowError(ProviderError);

    try {
      new OllamaProvider({ baseUrl: "https://ollama.com" });
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).details).toEqual({
        provider: "ollama",
        code: "unsupported_feature",
        retryable: false,
      });
    }
  });

  it("discovers installed local models via /api/tags and filters out cloud/remote entries", async () => {
    let capturedUrl: string | URL | undefined;
    let capturedMethod: string | undefined;

    const provider = new OllamaProvider({
      fetch: async (url, init) => {
        capturedUrl = url;
        capturedMethod = init?.method;
        return jsonResponse({
          models: [
            { name: "qwen2.5-coder:7b", model: "qwen2.5-coder:7b", size: 4_500_000_000 },
            { name: "qwen3:8b", model: "qwen3:8b", size: 5_000_000_000 },
            { name: "deepseek-v3:cloud", model: "deepseek-v3:cloud" },
            {
              name: "gemma4:31b",
              model: "gemma4:31b",
              remote_host: "https://ollama.com",
              remote_model: "gemma4:31b",
            },
          ],
        });
      },
    });

    const models = await provider.listModels();

    expect(capturedUrl).toBe("http://localhost:11434/api/tags");
    expect(capturedMethod).toBe("GET");
    expect(models.map((m) => m.id)).toEqual(["qwen2.5-coder:7b", "qwen3:8b"]);
    expect(models.every((m) => m.provider === "ollama")).toBe(true);
  });

  it("inspects model capabilities through /api/show", async () => {
    const provider = new OllamaProvider({
      fetch: async (url, init) => {
        expect(url).toBe("http://localhost:11434/api/show");
        expect(JSON.parse(String(init?.body))).toEqual({ model: "qwen3:8b" });
        return jsonResponse({
          capabilities: ["completion", "tools", "thinking"],
        });
      },
    });

    const capabilities = await provider.inspectModelCapabilities("qwen3:8b");
    expect(capabilities).toEqual({
      streaming: true,
      toolCalling: true,
      vision: false,
      reasoning: true,
    });
  });

  it("maps native /api/chat request, conversation history, options, thinking, text, and token usage", async () => {
    let capturedUrl: string | URL | undefined;
    let capturedBody: Record<string, unknown> | undefined;

    const provider = new OllamaProvider({
      fetch: async (url, init) => {
        capturedUrl = url;
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({
          model: "qwen3:8b",
          created_at: "2026-12-22T10:00:00Z",
          message: {
            role: "assistant",
            thinking: "The file declares herbie-cli.",
            content: "The package name is herbie-cli.",
          },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 88,
          eval_count: 19,
        });
      },
    });

    const request: ProviderRequest = {
      model: { provider: "ollama", id: "qwen3:8b" },
      context: createConversation(),
      tools: sampleTools,
      options: {
        temperature: 0.2,
        maxTokens: 256,
      },
    };

    const response = await provider.generate(request);

    expect(capturedUrl).toBe("http://localhost:11434/api/chat");
    expect(capturedBody).toEqual({
      model: "qwen3:8b",
      stream: false,
      options: {
        temperature: 0.2,
        num_predict: 256,
      },
      messages: [
        { role: "system", content: "You are Herbie running locally via Ollama." },
        {
          role: "user",
          content: "Inspect this file and image.",
          images: ["iVBORw=="],
        },
        {
          role: "assistant",
          content: "Checking package.json...",
          thinking: "I will read package.json.",
          tool_calls: [
            {
              type: "function",
              function: {
                name: "read_file",
                arguments: { path: "package.json" },
              },
            },
          ],
        },
        {
          role: "tool",
          tool_name: "read_file",
          content: '{"name":"herbie-cli"}',
        },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read a workspace file",
            parameters: sampleTools[0]?.parameters,
          },
        },
      ],
    });

    expect(response).toEqual({
      model: { provider: "ollama", id: "qwen3:8b" },
      finishReason: "stop",
      usage: {
        inputTokens: 88,
        outputTokens: 19,
      },
      message: {
        role: "assistant",
        content: [
          { type: "thinking", text: "The file declares herbie-cli." },
          { type: "text", text: "The package name is herbie-cli." },
        ],
      },
    });
  });

  it("handles multiple tool calls, fallback call IDs, and malformed tool arguments", async () => {
    const provider = new OllamaProvider({
      fetch: async () =>
        jsonResponse({
          model: "qwen3:8b",
          done: true,
          done_reason: "stop",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                function: {
                  name: "read_file",
                  arguments: { path: "README.md" },
                },
              },
              {
                id: "explicit_id_2",
                function: {
                  name: "read_file",
                  arguments: '{"path":"ROADMAP.md"',
                },
              },
              {
                function: {
                  name: "read_file",
                  arguments: ["bad-array"],
                },
              },
            ],
          },
        }),
    });

    const response = await provider.generate({
      model: { provider: "ollama", id: "qwen3:8b" },
      context: {
        systemPrompt: "",
        messages: [{ role: "user", content: [{ type: "text", text: "Read docs." }] }],
      },
      tools: sampleTools,
    });

    expect(response.finishReason).toBe("tool_calls");
    expect(response.usage).toBeUndefined();
    expect(response.message.content).toHaveLength(3);
    expect(response.message.content[0]).toEqual({
      type: "tool_call",
      id: "ollama_call_0",
      name: "read_file",
      arguments: { status: "parsed", value: { path: "README.md" } },
    });
    expect(response.message.content[1]).toMatchObject({
      type: "tool_call",
      id: "explicit_id_2",
      name: "read_file",
      arguments: { status: "invalid", raw: '{"path":"ROADMAP.md"' },
    });
    expect(response.message.content[2]).toEqual({
      type: "tool_call",
      id: "ollama_call_2",
      name: "read_file",
      arguments: {
        status: "invalid",
        raw: '["bad-array"]',
        error: "Tool arguments must be a valid JSON object",
      },
    });
  });

  it("rejects provider mismatch, cloud model tags, and unsupported capabilities before network calls", async () => {
    let fetchCalled = false;
    const noCallFetch: FetchLike = async () => {
      fetchCalled = true;
      return jsonResponse({});
    };

    const provider = new OllamaProvider({
      modelCapabilities: {
        "phi3:mini": {
          streaming: true,
          toolCalling: false,
          vision: false,
          reasoning: false,
        },
      },
      fetch: noCallFetch,
    });

    // Provider mismatch
    await expect(
      provider.generate({
        model: { provider: "groq", id: "qwen3:8b" },
        context: { systemPrompt: "", messages: [] },
      }),
    ).rejects.toMatchObject({
      details: { provider: "ollama", code: "invalid_request", retryable: false },
    });

    // Cloud model tag blocked under local-only policy
    await expect(
      provider.generate({
        model: { provider: "ollama", id: "deepseek-v3:cloud" },
        context: { systemPrompt: "", messages: [] },
      }),
    ).rejects.toMatchObject({
      details: { provider: "ollama", code: "unsupported_feature", retryable: false },
    });

    // Unsupported tool calling
    await expect(
      provider.generate({
        model: { provider: "ollama", id: "phi3:mini" },
        context: {
          systemPrompt: "",
          messages: [{ role: "user", content: [{ type: "text", text: "use tool" }] }],
        },
        tools: sampleTools,
      }),
    ).rejects.toMatchObject({
      details: { provider: "ollama", code: "unsupported_feature", retryable: false },
    });

    // Unsupported vision
    await expect(
      provider.generate({
        model: { provider: "ollama", id: "phi3:mini" },
        context: {
          systemPrompt: "",
          messages: [
            {
              role: "user",
              content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
            },
          ],
        },
      }),
    ).rejects.toMatchObject({
      details: { provider: "ollama", code: "unsupported_feature", retryable: false },
    });

    // Image inside ToolResultMessage
    await expect(
      provider.generate({
        model: { provider: "ollama", id: "qwen3:8b" },
        context: {
          systemPrompt: "",
          messages: [
            {
              role: "tool",
              toolCallId: "call_1",
              toolName: "capture",
              content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
              isError: false,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({
      details: { provider: "ollama", code: "unsupported_feature", retryable: false },
    });

    expect(fetchCalled).toBe(false);
  });

  it("provides helpful errors when Ollama is not running, a model is unavailable, or capabilities fail on server", async () => {
    const request: ProviderRequest = {
      model: { provider: "ollama", id: "qwen2.5-coder:7b" },
      context: {
        systemPrompt: "",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
    };

    // Ollama daemon not running
    const offlineProvider = new OllamaProvider({
      fetch: async () => {
        throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:11434");
      },
    });

    let offlineErr: unknown;
    try {
      await offlineProvider.generate(request);
    } catch (error: unknown) {
      offlineErr = error;
    }
    expect(offlineErr).toBeInstanceOf(ProviderError);
    expect((offlineErr as ProviderError).details).toMatchObject({
      provider: "ollama",
      code: "network",
      retryable: true,
    });
    expect((offlineErr as ProviderError).message).toContain("ollama serve");

    await expect(offlineProvider.listModels()).rejects.toThrow(/ollama serve/i);

    // Local model not pulled (HTTP 404)
    const missingModelProvider = new OllamaProvider({
      fetch: async () =>
        jsonResponse({ error: "model 'qwen2.5-coder:7b' not found" }, { status: 404 }),
    });

    let missingErr: unknown;
    try {
      await missingModelProvider.generate(request);
    } catch (error: unknown) {
      missingErr = error;
    }
    expect(missingErr).toBeInstanceOf(ProviderError);
    expect((missingErr as ProviderError).details).toMatchObject({
      provider: "ollama",
      code: "model_not_found",
      retryable: false,
      statusCode: 404,
    });
    expect((missingErr as ProviderError).message).toContain("ollama pull qwen2.5-coder:7b");

    // Server reports model does not support tools (HTTP 400)
    const noToolsServerProvider = new OllamaProvider({
      fetch: async () =>
        jsonResponse(
          { error: "registry.ollama.ai/library/phi3:mini does not support tools" },
          {
            status: 400,
          },
        ),
    });

    await expect(
      noToolsServerProvider.generate({ ...request, tools: sampleTools }),
    ).rejects.toMatchObject({
      details: {
        provider: "ollama",
        code: "unsupported_feature",
        retryable: false,
        statusCode: 400,
      },
    });

    // Invalid response schema
    const invalidSchemaProvider = new OllamaProvider({
      fetch: async () => jsonResponse({ model: "qwen3:8b", done: true }),
    });

    await expect(invalidSchemaProvider.generate(request)).rejects.toMatchObject({
      details: { provider: "ollama", code: "invalid_response", retryable: false },
    });
  });

  it("supports AbortSignal cancellation, timeouts, and registration alongside GroqProvider in ProviderRegistry", async () => {
    const hangingFetch: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });

    const controller = new AbortController();
    const ollama = new OllamaProvider({ timeoutMs: 5_000, fetch: hangingFetch });

    const pending = ollama.generate({
      model: { provider: "ollama", id: "qwen3:8b" },
      context: {
        systemPrompt: "",
        messages: [{ role: "user", content: [{ type: "text", text: "cancel" }] }],
      },
      options: { signal: controller.signal },
    });
    controller.abort("cancelled");

    await expect(pending).rejects.toMatchObject({
      details: { provider: "ollama", code: "aborted", retryable: false },
    });

    const timeoutOllama = new OllamaProvider({ timeoutMs: 15, fetch: hangingFetch });
    await expect(
      timeoutOllama.generate({
        model: { provider: "ollama", id: "qwen3:8b" },
        context: {
          systemPrompt: "",
          messages: [{ role: "user", content: [{ type: "text", text: "timeout" }] }],
        },
      }),
    ).rejects.toMatchObject({
      details: { provider: "ollama", code: "timeout", retryable: true },
    });

    // Verify both adapters plug cleanly into ProviderRegistry behind LLMProvider
    const registry = new ProviderRegistry();
    const groq = new GroqProvider({ apiKey: "gsk_registryTestKey1234567890" });
    registry.register(groq);
    registry.register(ollama);

    expect(registry.has("groq")).toBe(true);
    expect(registry.has("ollama")).toBe(true);
    expect(registry.get("groq")).toBe(groq);
    expect(registry.get("ollama")).toBe(ollama);
  });
});
