import { describe, expect, it } from "vitest";
import type { ConversationContext } from "../../src/core/messages.js";
import { ProviderError } from "../../src/providers/errors.js";
import { GROQ_FREE_TIER_MODELS, GROQ_PROVIDER_ID, GroqProvider } from "../../src/providers/groq.js";
import type { FetchLike } from "../../src/providers/shared/http.js";
import type { ModelInfo, ProviderRequest, ToolDefinition } from "../../src/providers/types.js";

const FAKE_GROQ_KEY = "gsk_testGroqApiKeyNotReal1234567890";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Response(JSON.stringify(body), { ...init, headers });
}

function createSampleContext(): ConversationContext {
  return {
    systemPrompt: "You are Herbie, a concise TypeScript coding assistant.",
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "Inspect package.json and check scripts." }],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "I should read package.json first." },
          { type: "text", text: "Reading package.json." },
          {
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            arguments: { status: "parsed", value: { path: "package.json" } },
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "call_1",
        toolName: "read_file",
        content: [{ type: "text", text: '{"name":"herbie-cli"}' }],
        isError: false,
      },
    ],
  };
}

const sampleTools: readonly ToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a file from the workspace",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
      },
      required: ["path"],
    },
  },
];

describe("GroqProvider", () => {
  it("rejects missing or whitespace-only GROQ_API_KEY", () => {
    expect(() => new GroqProvider({ apiKey: "" })).toThrowError(ProviderError);
    expect(() => new GroqProvider({ apiKey: "   " })).toThrowError(/GROQ_API_KEY is required/i);

    try {
      new GroqProvider({ apiKey: "" });
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).details).toEqual({
        provider: GROQ_PROVIDER_ID,
        code: "authentication",
        retryable: false,
      });
    }
  });

  it("maps system prompts, conversation history, tools, options, text responses, usage, and rate-limit headers", async () => {
    let capturedUrl: string | URL | undefined;
    let capturedHeaders: Record<string, string> | undefined;
    let capturedBody: Record<string, unknown> | undefined;

    const mockFetch: FetchLike = async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init?.headers as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;

      return jsonResponse(
        {
          id: "chatcmpl_groq_123",
          model: "openai/gpt-oss-120b",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                reasoning: "package.json declares herbie-cli.",
                content: "The package name is herbie-cli.",
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 150,
            completion_tokens: 24,
            total_tokens: 174,
            prompt_tokens_details: {
              cached_tokens: 32,
            },
          },
        },
        {
          status: 200,
          headers: {
            "x-ratelimit-limit-requests": "1000",
            "x-ratelimit-remaining-requests": "999",
            "x-ratelimit-limit-tokens": "8000",
            "x-ratelimit-remaining-tokens": "7826",
            "x-ratelimit-reset-tokens": "1.2s",
          },
        },
      );
    };

    const provider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: mockFetch,
    });

    expect(provider.id).toBe("groq");
    expect(provider.listModels().length).toBe(GROQ_FREE_TIER_MODELS.length);

    const request: ProviderRequest = {
      model: { provider: "groq", id: "openai/gpt-oss-120b" },
      context: createSampleContext(),
      tools: sampleTools,
      options: {
        temperature: 0.1,
        maxTokens: 512,
      },
    };

    const response = await provider.generate(request);

    expect(capturedUrl).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(capturedHeaders?.Authorization).toBe(`Bearer ${FAKE_GROQ_KEY}`);
    expect(capturedBody).toEqual({
      model: "openai/gpt-oss-120b",
      stream: false,
      temperature: 0.1,
      max_tokens: 512,
      messages: [
        { role: "system", content: "You are Herbie, a concise TypeScript coding assistant." },
        { role: "user", content: "Inspect package.json and check scripts." },
        {
          role: "assistant",
          content: "Reading package.json.",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "read_file",
                arguments: '{"path":"package.json"}',
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_1",
          name: "read_file",
          content: '{"name":"herbie-cli"}',
        },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read a file from the workspace",
            parameters: sampleTools[0]?.parameters,
          },
        },
      ],
    });

    expect(response.model).toEqual({ provider: "groq", id: "openai/gpt-oss-120b" });
    expect(response.finishReason).toBe("stop");
    expect(response.usage).toEqual({
      inputTokens: 150,
      outputTokens: 24,
      cachedInputTokens: 32,
    });
    expect(response.message.content).toEqual([
      { type: "thinking", text: "package.json declares herbie-cli." },
      { type: "text", text: "The package name is herbie-cli." },
    ]);
    expect(response.message.metadata).toEqual({
      provider: "groq",
      data: {
        responseId: "chatcmpl_groq_123",
        rateLimit: {
          "x-ratelimit-limit-requests": "1000",
          "x-ratelimit-remaining-requests": "999",
          "x-ratelimit-limit-tokens": "8000",
          "x-ratelimit-remaining-tokens": "7826",
          "x-ratelimit-reset-tokens": "1.2s",
        },
      },
    });
  });

  it("handles multiple tool calls and malformed tool arguments without crashing", async () => {
    const mockFetch: FetchLike = async () =>
      jsonResponse({
        id: "chatcmpl_tools",
        model: "openai/gpt-oss-20b",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_ok_1",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: '{"path":"README.md"}',
                  },
                },
                {
                  id: "call_bad_2",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: '{"path":"ROADMAP.md"',
                  },
                },
                {
                  id: "call_non_obj_3",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: '["not-an-object"]',
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      });

    const provider = new GroqProvider({ apiKey: FAKE_GROQ_KEY, fetch: mockFetch });
    const response = await provider.generate({
      model: { provider: "groq", id: "openai/gpt-oss-20b" },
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
      id: "call_ok_1",
      name: "read_file",
      arguments: { status: "parsed", value: { path: "README.md" } },
    });
    expect(response.message.content[1]).toMatchObject({
      type: "tool_call",
      id: "call_bad_2",
      name: "read_file",
      arguments: {
        status: "invalid",
        raw: '{"path":"ROADMAP.md"',
      },
    });
    expect(response.message.content[2]).toEqual({
      type: "tool_call",
      id: "call_non_obj_3",
      name: "read_file",
      arguments: {
        status: "invalid",
        raw: '["not-an-object"]',
        error: "Tool arguments must decode to a JSON object",
      },
    });
  });

  it("maps finish reasons across stop, tool_calls, length, content_filter, and unknown", async () => {
    const reasons: readonly [string | null, string][] = [
      ["stop", "stop"],
      ["tool_calls", "tool_calls"],
      ["length", "length"],
      ["content_filter", "content_filter"],
      ["unexpected_reason", "unknown"],
      [null, "unknown"],
    ];

    for (const [wireReason, expected] of reasons) {
      const provider = new GroqProvider({
        apiKey: FAKE_GROQ_KEY,
        fetch: async () =>
          jsonResponse({
            model: "openai/gpt-oss-20b",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: wireReason,
              },
            ],
          }),
      });

      const response = await provider.generate({
        model: { provider: "groq", id: "openai/gpt-oss-20b" },
        context: {
          systemPrompt: "",
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        },
      });
      expect(response.finishReason).toBe(expected);
    }
  });

  it("rejects invalid Groq response schemas with invalid_response", async () => {
    const provider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () =>
        jsonResponse({
          model: "openai/gpt-oss-120b",
          choices: [],
        }),
    });

    await expect(
      provider.generate({
        model: { provider: "groq", id: "openai/gpt-oss-120b" },
        context: {
          systemPrompt: "",
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        },
      }),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: {
        provider: "groq",
        code: "invalid_response",
        retryable: false,
      },
    });
  });

  it("validates provider ID mismatch, free-only model catalog restriction, and unsupported capabilities", async () => {
    let networkCalled = false;
    const noCallFetch: FetchLike = async () => {
      networkCalled = true;
      return jsonResponse({});
    };

    const customNoToolModel: ModelInfo = {
      provider: "groq",
      id: "mock/no-tools-model",
      name: "No Tools Free Model",
      capabilities: {
        streaming: true,
        toolCalling: false,
        vision: false,
        reasoning: false,
      },
    };

    const provider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      freeTierModels: [...GROQ_FREE_TIER_MODELS, customNoToolModel],
      fetch: noCallFetch,
    });

    // Provider ID mismatch
    await expect(
      provider.generate({
        model: { provider: "ollama", id: "openai/gpt-oss-120b" },
        context: { systemPrompt: "", messages: [] },
      }),
    ).rejects.toMatchObject({
      details: { provider: "groq", code: "invalid_request", retryable: false },
    });

    // Unverified / non-free-tier model rejected under free-only policy
    await expect(
      provider.generate({
        model: { provider: "groq", id: "paid/enterprise-model" },
        context: { systemPrompt: "", messages: [] },
      }),
    ).rejects.toMatchObject({
      details: { provider: "groq", code: "unsupported_feature", retryable: false },
    });

    // Tool calling on model without toolCalling capability
    await expect(
      provider.generate({
        model: { provider: "groq", id: "mock/no-tools-model" },
        context: {
          systemPrompt: "",
          messages: [{ role: "user", content: [{ type: "text", text: "run tool" }] }],
        },
        tools: sampleTools,
      }),
    ).rejects.toMatchObject({
      details: { provider: "groq", code: "unsupported_feature", retryable: false },
    });

    // Vision image on non-vision model (openai/gpt-oss-120b has vision: false)
    await expect(
      provider.generate({
        model: { provider: "groq", id: "openai/gpt-oss-120b" },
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
      details: { provider: "groq", code: "unsupported_feature", retryable: false },
    });

    // Image inside ToolResultMessage rejected even on vision-capable model
    await expect(
      provider.generate({
        model: { provider: "groq", id: "qwen/qwen3.8-27b" },
        context: {
          systemPrompt: "",
          messages: [
            {
              role: "tool",
              toolCallId: "call_img",
              toolName: "screenshot",
              content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
              isError: false,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({
      details: { provider: "groq", code: "unsupported_feature", retryable: false },
    });

    expect(networkCalled).toBe(false);
  });

  it("maps vision user messages to data URIs on vision-capable free models", async () => {
    let sentMessages: unknown;
    const provider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async (_url, init) => {
        sentMessages = (JSON.parse(String(init?.body)) as { messages: unknown }).messages;
        return jsonResponse({
          model: "qwen/qwen3.8-27b",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "It is a PNG pixel." },
              finish_reason: "stop",
            },
          ],
        });
      },
    });

    await provider.generate({
      model: { provider: "groq", id: "qwen/qwen3.8-27b" },
      context: {
        systemPrompt: "",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Describe image" },
              { type: "image", mimeType: "image/png", data: "iVBORw==" },
            ],
          },
        ],
      },
    });

    expect(sentMessages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Describe image" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==" } },
        ],
      },
    ]);
  });

  it("handles HTTP 401, 403, 404, 413, transient 429, daily quota 429, 5xx, and redacts API keys", async () => {
    const request: ProviderRequest = {
      model: { provider: "groq", id: "openai/gpt-oss-120b" },
      context: {
        systemPrompt: "",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      },
    };

    // 401 with leaked key in response body -> redacted
    const authProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () =>
        jsonResponse({ error: { message: `Invalid API key ${FAKE_GROQ_KEY}` } }, { status: 401 }),
    });

    let authErr: unknown;
    try {
      await authProvider.generate(request);
    } catch (error: unknown) {
      authErr = error;
    }
    expect(authErr).toBeInstanceOf(ProviderError);
    expect((authErr as ProviderError).details).toMatchObject({
      provider: "groq",
      code: "authentication",
      retryable: false,
      statusCode: 401,
    });
    expect((authErr as ProviderError).message).not.toContain(FAKE_GROQ_KEY);
    expect((authErr as ProviderError).message).toContain("[REDACTED]");

    // 403 forbidden
    const forbiddenProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () => jsonResponse({ error: { message: "Forbidden" } }, { status: 403 }),
    });
    await expect(forbiddenProvider.generate(request)).rejects.toMatchObject({
      details: { code: "authentication", retryable: false, statusCode: 403 },
    });

    // 404 model not found
    const notFoundProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () => jsonResponse({ error: { message: "Model not found" } }, { status: 404 }),
    });
    await expect(notFoundProvider.generate(request)).rejects.toMatchObject({
      details: { code: "model_not_found", retryable: false, statusCode: 404 },
    });

    // 413 payload / TPM size limit
    const tooLargeProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () =>
        jsonResponse({ error: { message: "Request too large for TPM" } }, { status: 413 }),
    });
    await expect(tooLargeProvider.generate(request)).rejects.toMatchObject({
      details: { code: "context_length", retryable: false, statusCode: 413 },
    });

    // Transient 429 rate limit with Retry-After
    const rateLimitProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () =>
        jsonResponse(
          { error: { message: "Rate limit reached for requests per minute (RPM)." } },
          { status: 429, headers: { "retry-after": "5.289" } },
        ),
    });
    await expect(rateLimitProvider.generate(request)).rejects.toMatchObject({
      details: {
        provider: "groq",
        code: "rate_limit",
        retryable: true,
        statusCode: 429,
        retryAfterMs: 5_289,
      },
    });

    // Daily free-tier quota exhaustion 429 -> non-retryable, clear message
    const quotaProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () =>
        jsonResponse(
          {
            error: {
              message: "Rate limit reached for tokens per day (TPD): Limit 200000.",
              code: "rate_limit_exceeded",
            },
          },
          { status: 429, headers: { "retry-after": "3600" } },
        ),
    });
    let quotaErr: unknown;
    try {
      await quotaProvider.generate(request);
    } catch (error: unknown) {
      quotaErr = error;
    }
    expect(quotaErr).toBeInstanceOf(ProviderError);
    expect((quotaErr as ProviderError).details).toMatchObject({
      provider: "groq",
      code: "rate_limit",
      retryable: false,
      statusCode: 429,
      retryAfterMs: 3_600_000,
    });
    expect((quotaErr as ProviderError).message).toContain("free-tier quota exhausted");

    // 503 server error
    const serverErrorProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () =>
        jsonResponse({ error: { message: "Service unavailable" } }, { status: 503 }),
    });
    await expect(serverErrorProvider.generate(request)).rejects.toMatchObject({
      details: { code: "server_error", retryable: true, statusCode: 503 },
    });
  });

  it("propagates AbortSignal cancellation and request timeout", async () => {
    const hangingFetch: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });

    const controller = new AbortController();
    const provider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      timeoutMs: 5_000,
      fetch: hangingFetch,
    });

    const pending = provider.generate({
      model: { provider: "groq", id: "openai/gpt-oss-120b" },
      context: {
        systemPrompt: "",
        messages: [{ role: "user", content: [{ type: "text", text: "cancel me" }] }],
      },
      options: { signal: controller.signal },
    });

    controller.abort("cancelled");
    await expect(pending).rejects.toMatchObject({
      details: { provider: "groq", code: "aborted", retryable: false },
    });

    const timeoutProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      timeoutMs: 15,
      fetch: hangingFetch,
    });

    await expect(
      timeoutProvider.generate({
        model: { provider: "groq", id: "openai/gpt-oss-120b" },
        context: {
          systemPrompt: "",
          messages: [{ role: "user", content: [{ type: "text", text: "timeout me" }] }],
        },
      }),
    ).rejects.toMatchObject({
      details: { provider: "groq", code: "timeout", retryable: true },
    });
  });
});
