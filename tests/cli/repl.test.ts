import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { startCli } from "../../src/cli/index.js";
import { sanitizeHistoryForModelSwitch } from "../../src/cli/session.js";
import type { TerminalIO } from "../../src/cli/ui/renderer.js";
import type { Message } from "../../src/core/messages.js";
import { formatVersionBanner } from "../../src/index.js";
import { GROQ_FREE_TIER_MODELS } from "../../src/providers/models.js";
import type { FetchLike } from "../../src/providers/shared/http.js";

const FAKE_GROQ_KEY = "gsk_testFakeKeyNeverReal987654321";

function createTestIO() {
  const stdout: string[] = [];
  const stderr: string[] = [];

  const io: TerminalIO = {
    write(text: string): void {
      stdout.push(text);
    },
    writeLine(line = ""): void {
      stdout.push(`${line}\n`);
    },
    writeError(line: string): void {
      stderr.push(`${line}\n`);
    },
  };

  return {
    io,
    getStdout: () => stdout.join(""),
    getStderr: () => stderr.join(""),
  };
}

function createJsonResponse(
  payload: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function createGroqChatResponse(
  model: string,
  content: string,
  options?: { readonly reasoning?: string; readonly headers?: Record<string, string> },
): Response {
  return createJsonResponse(
    {
      id: "chatcmpl_mock_1",
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content,
            ...(options?.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 20,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 4 },
      },
    },
    200,
    options?.headers,
  );
}

function createOllamaChatResponse(model: string, content: string, thinking?: string): Response {
  return createJsonResponse({
    model,
    done: true,
    done_reason: "stop",
    message: {
      role: "assistant",
      content,
      ...(thinking !== undefined ? { thinking } : {}),
    },
    prompt_eval_count: 15,
    eval_count: 8,
  });
}

function createGroqSseResponse(
  model: string,
  textParts: readonly string[],
  options?: { readonly reasoning?: string; readonly headers?: Record<string, string> },
): Response {
  const chunks: string[] = [];
  if (options?.reasoning !== undefined) {
    chunks.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_sse_1",
        model,
        choices: [{ index: 0, delta: { reasoning: options.reasoning }, finish_reason: null }],
      })}\n\n`,
    );
  }
  for (const part of textParts) {
    chunks.push(
      `data: ${JSON.stringify({
        id: "chatcmpl_sse_1",
        model,
        choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
      })}\n\n`,
    );
  }
  chunks.push(
    `data: ${JSON.stringify({
      id: "chatcmpl_sse_1",
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 20,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 4 },
      },
    })}\n\n`,
  );
  chunks.push("data: [DONE]\n\n");

  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });

  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", ...options?.headers },
  });
}

function createOllamaNdjsonResponse(
  model: string,
  textParts: readonly string[],
  thinking?: string,
): Response {
  const lines: string[] = [];
  if (thinking !== undefined) {
    lines.push(
      `${JSON.stringify({ model, message: { role: "assistant", content: "", thinking }, done: false })}\n`,
    );
  }
  for (const part of textParts) {
    lines.push(
      `${JSON.stringify({ model, message: { role: "assistant", content: part }, done: false })}\n`,
    );
  }
  lines.push(
    `${JSON.stringify({
      model,
      message: { role: "assistant", content: "" },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 15,
      eval_count: 8,
    })}\n`,
  );

  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    },
  });

  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  });
}

function createTtyPassThrough(): PassThrough & { isTTY: boolean } {
  const stream = new PassThrough() as PassThrough & { isTTY: boolean };
  stream.isTTY = true;
  return stream;
}

describe("startCli flags and non-interactive single-prompt execution", () => {
  it("prints version on --version and help on --help", async () => {
    const ver = createTestIO();
    expect(await startCli(["--version"], { env: {}, io: ver.io })).toBe(0);
    expect(ver.getStdout()).toBe(`${formatVersionBanner()}\n`);
    expect(ver.getStderr()).toBe("");

    const help = createTestIO();
    expect(await startCli(["--help"], { env: {}, io: help.io })).toBe(0);
    expect(help.getStdout()).toContain("Usage");
    expect(help.getStdout()).toContain("/model");
    expect(help.getStdout()).toContain("/provider");
    expect(help.getStderr()).toBe("");
  });

  it("runs a clean non-interactive Groq prompt in --no-stream mode without banner, reasoning, or metadata", async () => {
    const { io, getStdout, getStderr } = createTestIO();
    let sentStreamFlag: unknown;

    const groqFetch: FetchLike = async (_url, init) => {
      sentStreamFlag = (JSON.parse(String(init?.body)) as { stream?: unknown }).stream;
      return createGroqChatResponse("openai/gpt-oss-120b", "TypeScript adds static types.", {
        reasoning: "Internal reasoning that must stay hidden.",
      });
    };

    const code = await startCli(["--no-stream", "-p", "What is TypeScript?"], {
      env: { GROQ_API_KEY: FAKE_GROQ_KEY },
      io,
      groqFetch,
    });

    expect(code).toBe(0);
    expect(sentStreamFlag).toBe(false);
    expect(getStdout()).toBe("TypeScript adds static types.\n");
    expect(getStdout()).not.toContain("HERBIE");
    expect(getStdout()).not.toContain("Internal reasoning");
    expect(getStderr()).toBe("");
  });

  it("streams progressive Groq SSE text in default single-prompt -p mode without duplicates", async () => {
    const writes: string[] = [];
    const { io, getStdout, getStderr } = createTestIO();
    const trackingIo: TerminalIO = {
      write: (text) => {
        writes.push(text);
        io.write(text);
      },
      writeLine: (line) => io.writeLine(line),
      writeError: (line) => io.writeError(line),
    };
    let sentStreamFlag: unknown;

    const groqFetch: FetchLike = async (_url, init) => {
      sentStreamFlag = (JSON.parse(String(init?.body)) as { stream?: unknown }).stream;
      return createGroqSseResponse("openai/gpt-oss-120b", ["TypeScript ", "streams ", "live!"], {
        reasoning: "Hidden SSE thought.",
      });
    };

    const code = await startCli(["-p", "Stream hi"], {
      env: { GROQ_API_KEY: FAKE_GROQ_KEY },
      io: trackingIo,
      groqFetch,
    });

    expect(code).toBe(0);
    expect(sentStreamFlag).toBe(true);
    expect(writes).toEqual(["TypeScript ", "streams ", "live!", "\n"]);
    expect(getStdout()).toBe("TypeScript streams live!\n");
    expect(getStdout()).not.toContain("Hidden SSE thought");
    expect(getStderr()).toBe("");
  });

  it("runs a clean non-interactive local Ollama prompt in both streaming and --no-stream modes", async () => {
    const nonStream = createTestIO();
    const codeNonStream = await startCli(
      ["--no-stream", "--provider", "ollama", "--model", "qwen3:8b", "-p", "Hi"],
      {
        env: {},
        io: nonStream.io,
        ollamaFetch: async () =>
          createOllamaChatResponse("qwen3:8b", "Hello from local Ollama.", "Hidden local thought."),
      },
    );

    expect(codeNonStream).toBe(0);
    expect(nonStream.getStdout()).toBe("Hello from local Ollama.\n");
    expect(nonStream.getStdout()).not.toContain("Hidden local thought");
    expect(nonStream.getStderr()).toBe("");

    const streamed = createTestIO();
    const codeStreamed = await startCli(
      ["--provider", "ollama", "--model", "qwen3:8b", "-p", "Hi"],
      {
        env: {},
        io: streamed.io,
        ollamaFetch: async () =>
          createOllamaNdjsonResponse("qwen3:8b", ["Hello ", "streaming ", "Ollama!"], "Hidden."),
      },
    );

    expect(codeStreamed).toBe(0);
    expect(streamed.getStdout()).toBe("Hello streaming Ollama!\n");
    expect(streamed.getStdout()).not.toContain("Hidden.");
    expect(streamed.getStderr()).toBe("");
  });

  it("handles missing credentials, quota exhaustion, unavailable local models, and credential redaction cleanly", async () => {
    // Missing GROQ_API_KEY
    const missingKey = createTestIO();
    expect(await startCli(["-p", "Hi"], { env: {}, io: missingKey.io })).toBe(1);
    expect(missingKey.getStderr()).toContain("GROQ_API_KEY");
    expect(missingKey.getStderr()).not.toContain("at ");

    // Missing OLLAMA_MODEL
    const missingOllamaModel = createTestIO();
    expect(
      await startCli(["--provider", "ollama", "-p", "Hi"], { env: {}, io: missingOllamaModel.io }),
    ).toBe(1);
    expect(missingOllamaModel.getStderr()).toContain("OLLAMA_MODEL");

    // 401 auth failure with leaked key redacted
    const authErr = createTestIO();
    expect(
      await startCli(["-p", "Hi"], {
        env: { GROQ_API_KEY: FAKE_GROQ_KEY },
        io: authErr.io,
        groqFetch: async () =>
          createJsonResponse({ error: { message: `Bad key ${FAKE_GROQ_KEY}` } }, 401),
      }),
    ).toBe(1);
    expect(authErr.getStderr()).not.toContain(FAKE_GROQ_KEY);
    expect(authErr.getStderr()).toContain("[REDACTED]");

    // 429 quota exhaustion
    const quotaErr = createTestIO();
    expect(
      await startCli(["-p", "Hi"], {
        env: { GROQ_API_KEY: FAKE_GROQ_KEY },
        io: quotaErr.io,
        groqFetch: async () =>
          createJsonResponse(
            { error: { message: "Rate limit reached for tokens per day (TPD)." } },
            429,
            { "retry-after": "60" },
          ),
      }),
    ).toBe(1);
    expect(quotaErr.getStderr()).toContain("free-tier quota exhausted");
    expect(quotaErr.getStderr()).toContain("/provider ollama");

    // Ollama unavailable model (404)
    const missingLocal = createTestIO();
    expect(
      await startCli(["--provider", "ollama", "--model", "missing:latest", "-p", "Hi"], {
        env: {},
        io: missingLocal.io,
        ollamaFetch: async () =>
          createJsonResponse({ error: "model 'missing:latest' not found" }, 404),
      }),
    ).toBe(1);
    expect(missingLocal.getStderr()).toContain("ollama pull missing:latest");
  });
});

describe("interactive REPL, slash commands, history, and provider switching", () => {
  it("renders welcome screen, handles all slash commands, validates free-only rules, and exits cleanly", async () => {
    const { io, getStdout, getStderr } = createTestIO();
    const input = new PassThrough();
    const output = new PassThrough();

    const ollamaFetch: FetchLike = async (url) => {
      if (String(url).endsWith("/api/tags")) {
        return createJsonResponse({
          models: [{ name: "qwen3:8b" }, { name: "qwen2.5-coder:7b" }],
        });
      }
      return createJsonResponse({ error: "unexpected" }, 500);
    };

    const replPromise = startCli([], {
      env: {},
      cwd: "C:\\workspace\\herbie-cli",
      io,
      input,
      output,
      capabilities: { isTTY: false, columns: 90, colorLevel: "none", unicode: true },
      ollamaFetch,
    });

    input.write(
      `${[
        "/help",
        "/status",
        "/model",
        "/model paid/non-free-model",
        "/provider groq",
        "/provider openai",
        "/provider",
        "/provider ollama",
        "/model",
        "/model deepseek-v3:cloud",
        "/model qwen2.5-coder:7b",
        "/status",
        "/clear",
        "/unknowncmd",
        "/exit",
      ].join("\n")}\n`,
    );
    input.end();

    const code = await replPromise;
    const stdout = getStdout();
    const stderr = getStderr();

    expect(code).toBe(0);
    expect(stdout).toContain("██▄▄▄  ▄████▄ ██▄██ ██▄▄▄▄      ▄████▄");
    expect(stdout).toContain("Built for developers. Free by design.");
    expect(stdout).toContain("███  ██  ██  ███");
    expect(stdout).toContain("herbie-cli");
    expect(stdout).toContain("Commands");
    expect(stdout).toContain("Groq free-tier models");
    for (const model of GROQ_FREE_TIER_MODELS) {
      expect(stdout).toContain(model.id);
    }
    expect(stderr).toContain("not in the Groq free-tier catalog");
    expect(stderr).toContain('Unsupported provider "openai"');
    expect(stdout).toContain("Switched provider to ollama (qwen3:8b).");
    expect(stdout).toContain("Local Ollama models");
    expect(stderr).toContain("cloud tag");
    expect(stdout).toContain("Switched model to ollama/qwen2.5-coder:7b.");
    expect(stdout).toContain("Local inference (no cloud API quota)");
    expect(stdout).toContain("Conversation history cleared.");
    expect(stdout).toContain('Unknown command "/unknowncmd"');
    expect(stdout).toContain("Goodbye.");
  });

  it("maintains multi-turn history, tracks quota/usage, strips provider metadata on switch, and resets on /clear", async () => {
    const { io, getStdout, getStderr } = createTestIO();
    const input = new PassThrough();
    const output = new PassThrough();
    const groqSentBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const ollamaSentBodies: Array<{
      messages: Array<{ role: string; content: unknown; thinking?: string }>;
    }> = [];
    let groqTurn = 0;

    const groqFetch: FetchLike = async (_url, init) => {
      groqTurn += 1;
      groqSentBodies.push(
        JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> },
      );
      return createGroqSseResponse("openai/gpt-oss-120b", ["Groq ", `reply ${groqTurn}`], {
        reasoning: `Groq secret thought ${groqTurn}`,
        headers: {
          "x-ratelimit-limit-requests": "1000",
          "x-ratelimit-remaining-requests": String(1000 - groqTurn),
          "x-ratelimit-limit-tokens": "8000",
          "x-ratelimit-remaining-tokens": "7900",
        },
      });
    };

    const ollamaFetch: FetchLike = async (url, init) => {
      if (String(url).endsWith("/api/tags")) {
        return createJsonResponse({ models: [{ name: "qwen3:8b" }] });
      }
      ollamaSentBodies.push(
        JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: unknown; thinking?: string }>;
        },
      );
      return createOllamaNdjsonResponse("qwen3:8b", ["Ollama ", "reply after switch"]);
    };

    const replPromise = startCli([], {
      env: { GROQ_API_KEY: FAKE_GROQ_KEY },
      io,
      input,
      output,
      capabilities: { isTTY: false, columns: 90, colorLevel: "none", unicode: false },
      groqFetch,
      ollamaFetch,
    });

    input.write(
      `${[
        "Turn one",
        "Turn two",
        "/status",
        "/provider ollama",
        "Turn three on Ollama",
        "/clear",
        "/status",
        "/exit",
      ].join("\n")}\n`,
    );
    input.end();

    const code = await replPromise;
    const stdout = getStdout();

    expect(code).toBe(0);
    expect(getStderr()).toBe("");
    expect(groqSentBodies).toHaveLength(2);
    expect(groqSentBodies[0]?.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(groqSentBodies[1]?.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);

    // After switching to Ollama, history text is preserved while Groq thinking/metadata are stripped.
    expect(ollamaSentBodies).toHaveLength(1);
    const ollamaMessages = ollamaSentBodies[0]?.messages ?? [];
    expect(ollamaMessages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    for (const msg of ollamaMessages) {
      expect(msg.thinking).toBeUndefined();
    }

    expect(stdout).toContain("Groq reply 1");
    expect(stdout).toContain("Groq reply 2");
    expect(stdout).not.toContain("Groq secret thought");
    expect(stdout).toContain("998/1000 req");
    expect(stdout).toContain("7900/8000 tok");
    expect(stdout).toContain("Stripped incompatible provider metadata");
    expect(stdout).toContain("Ollama reply after switch");
    expect(stdout).toContain("0 messages");
    expect(stdout).not.toContain(FAKE_GROQ_KEY);
  });

  it("sanitizes provider-specific metadata on both assistant and tool/user blocks when switching models", () => {
    const history: readonly Message[] = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Hello",
            metadata: { provider: "groq", data: { tag: "u1" } },
          },
        ],
      },
      {
        role: "assistant",
        metadata: { provider: "groq", data: { responseId: "resp_1" } },
        content: [
          {
            type: "thinking",
            text: "model thought",
            metadata: { provider: "groq", data: { sig: "s1" } },
          },
          {
            type: "text",
            text: "Reply",
            metadata: { provider: "groq", data: { cite: 1 } },
          },
        ],
      },
    ];

    const sameModel = sanitizeHistoryForModelSwitch(
      history,
      { provider: "groq", id: "openai/gpt-oss-120b" },
      { provider: "groq", id: "openai/gpt-oss-120b" },
    );
    expect(sameModel.sanitized).toBe(false);
    expect(sameModel.messages).toBe(history);

    const switched = sanitizeHistoryForModelSwitch(
      history,
      { provider: "groq", id: "openai/gpt-oss-120b" },
      { provider: "ollama", id: "qwen3:8b" },
    );
    expect(switched.sanitized).toBe(true);
    expect(switched.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Reply" }] },
    ]);
  });

  it("cancels an in-flight stream on Ctrl+C without corrupting history and exits cleanly on idle Ctrl+C", async () => {
    const beforeListeners = process.listenerCount("SIGINT");
    const { io, getStdout, getStderr } = createTestIO();
    const input = createTtyPassThrough();
    const output = new PassThrough();
    const capturedHistories: Array<Array<{ role: string; content: unknown }>> = [];

    let startedFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst = resolve;
    });
    let callCount = 0;

    const groqFetch: FetchLike = async (_url, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      capturedHistories.push(body.messages);

      if (callCount === 1) {
        startedFirst();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({
                  id: "chatcmpl_partial",
                  model: "openai/gpt-oss-120b",
                  choices: [{ index: 0, delta: { content: "Partial..." }, finish_reason: null }],
                })}\n\n`,
              ),
            );
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return createGroqSseResponse("openai/gpt-oss-120b", ["Recovered ", "after cancel."]);
    };

    const replPromise = startCli([], {
      env: { GROQ_API_KEY: FAKE_GROQ_KEY },
      io,
      input,
      output,
      capabilities: { isTTY: false, columns: 80, colorLevel: "none", unicode: false },
      groqFetch,
    });

    input.write("slow prompt\r");
    await firstStarted;
    await new Promise((resolve) => setTimeout(resolve, 20));
    input.write("\x03");
    await new Promise((resolve) => setTimeout(resolve, 25));

    input.write("next prompt\r");
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Idle Ctrl+C exits cleanly.
    input.write("\x03");

    const code = await replPromise;
    input.end();
    output.end();

    expect(code).toBe(0);
    // Second turn must NOT contain the cancelled first turn or partial assistant reply.
    expect(capturedHistories).toHaveLength(2);
    expect(capturedHistories[1]?.map((m) => m.role)).toEqual(["system", "user"]);
    expect(capturedHistories[1]?.[1]?.content).toBe("next prompt");
    expect(getStdout()).toContain("Partial...");
    expect(getStdout()).toContain("Request cancelled.");
    expect(getStdout()).toContain("Recovered after cancel.");
    expect(getStdout()).toContain("Exiting Herbie. Goodbye.");
    expect(getStderr()).toBe("");
    expect(process.listenerCount("SIGINT")).toBe(beforeListeners);
  });

  it("keeps conversation history consistent when a stream is interrupted mid-response", async () => {
    const { io, getStdout, getStderr } = createTestIO();
    const input = new PassThrough();
    const output = new PassThrough();
    const capturedHistories: Array<Array<{ role: string; content: unknown }>> = [];
    let callCount = 0;

    const groqFetch: FetchLike = async (_url, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      capturedHistories.push(body.messages);

      if (callCount === 1) {
        // Interrupted stream: emits text then closes without finish_reason or [DONE].
        const encoder = new TextEncoder();
        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  model: "openai/gpt-oss-120b",
                  choices: [{ index: 0, delta: { content: "Cut off" }, finish_reason: null }],
                })}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return new Response(bodyStream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }

      return createGroqSseResponse("openai/gpt-oss-120b", ["Clean next turn."]);
    };

    const replPromise = startCli([], {
      env: { GROQ_API_KEY: FAKE_GROQ_KEY },
      io,
      input,
      output,
      capabilities: { isTTY: false, columns: 80, colorLevel: "none", unicode: false },
      groqFetch,
    });

    input.write(`${["first interrupted", "second clean", "/status", "/exit"].join("\n")}\n`);
    input.end();

    const code = await replPromise;
    expect(code).toBe(0);
    expect(getStderr()).toContain("interrupted");
    expect(capturedHistories).toHaveLength(2);
    expect(capturedHistories[1]?.map((m) => m.role)).toEqual(["system", "user"]);
    expect(capturedHistories[1]?.[1]?.content).toBe("second clean");
    expect(getStdout()).toContain("Clean next turn.");
    expect(getStdout()).toContain("2 messages");
  });

  it("executes autonomous tool calls end-to-end in single-prompt (-p) and interactive REPL modes", async () => {
    // 1. Single-prompt Groq SSE autonomous calculator tool call
    const single = createTestIO();
    let groqTurn = 0;
    const groqBodies: Array<{
      messages: Array<{ role: string; content: unknown }>;
      tools?: unknown[];
    }> = [];

    const groqFetch: FetchLike = async (_url, init) => {
      groqTurn += 1;
      groqBodies.push(
        JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: unknown }>;
          tools?: unknown[];
        },
      );

      if (groqTurn === 1) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "chatcmpl_tc_1",
                  model: "openai/gpt-oss-120b",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: "call_calc_1",
                            type: "function",
                            function: {
                              name: "calculator",
                              arguments: '{"operation":"multiply","a":125,"b":48}',
                            },
                          },
                        ],
                      },
                      finish_reason: "tool_calls",
                    },
                  ],
                })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }

      return createGroqSseResponse("openai/gpt-oss-120b", ["125 × 48 = ", "6000"], {
        reasoning: "Hidden chain of thought",
      });
    };

    const singleCode = await startCli(["-p", "Calculate 125 multiplied by 48."], {
      env: { GROQ_API_KEY: FAKE_GROQ_KEY },
      io: single.io,
      capabilities: { isTTY: false, columns: 80, colorLevel: "none", unicode: true },
      groqFetch,
    });

    expect(singleCode).toBe(0);
    expect(single.getStderr()).toBe("");
    expect(groqBodies).toHaveLength(2);
    expect(groqBodies[0]?.tools).toHaveLength(3);
    expect(groqBodies[1]?.messages.find((m) => m.role === "tool")?.content).toBe("6000");
    expect(single.getStdout()).toContain("Calling calculator…");
    expect(single.getStdout()).toContain("✓ calculator completed");
    expect(single.getStdout()).toContain("125 × 48 = 6000");
    expect(single.getStdout()).not.toContain("Hidden chain of thought");

    // 2. Interactive REPL local Ollama NDJSON autonomous tool call
    const replIo = createTestIO();
    const input = new PassThrough();
    const output = new PassThrough();
    let ollamaTurn = 0;

    const ollamaFetch: FetchLike = async () => {
      ollamaTurn += 1;
      if (ollamaTurn === 1) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `${JSON.stringify({
                  model: "qwen3:8b",
                  message: {
                    role: "assistant",
                    content: "",
                    tool_calls: [{ function: { name: "echo", arguments: { text: "pong-local" } } }],
                  },
                  done: true,
                  done_reason: "stop",
                  prompt_eval_count: 20,
                  eval_count: 8,
                })}\n`,
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        });
      }

      return createOllamaNdjsonResponse("qwen3:8b", ["Echo returned: ", "pong-local"]);
    };

    const replPromise = startCli(["--provider", "ollama", "--model", "qwen3:8b"], {
      env: {},
      io: replIo.io,
      input,
      output,
      capabilities: { isTTY: false, columns: 80, colorLevel: "none", unicode: true },
      ollamaFetch,
    });

    input.write(`${["Use echo with pong-local", "/status", "/exit"].join("\n")}\n`);
    input.end();

    const replCode = await replPromise;
    expect(replCode).toBe(0);
    expect(replIo.getStderr()).toBe("");
    expect(replIo.getStdout()).toContain("Calling echo…");
    expect(replIo.getStdout()).toContain("✓ echo completed");
    expect(replIo.getStdout()).toContain("Echo returned: pong-local");
    // user + assistant(tool_call) + tool(result) + assistant(final) = 4 messages
    expect(replIo.getStdout()).toContain("4 messages");
  });

  it("cancels single-prompt (-p) runs cleanly via AbortSignal with exit code 130 and strips hostile escape sequences", async () => {
    // 1. Single-prompt cancellation via external AbortSignal
    const cancelIo = createTestIO();
    const controller = new AbortController();
    let fetchSignal: AbortSignal | undefined;

    const slowGroqFetch: FetchLike = async (_url, init) => {
      fetchSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });
    };

    const pending = startCli(["-p", "Take forever"], {
      env: { GROQ_API_KEY: FAKE_GROQ_KEY },
      io: cancelIo.io,
      capabilities: { isTTY: false, columns: 80, colorLevel: "none", unicode: false },
      signal: controller.signal,
      groqFetch: slowGroqFetch,
    });

    setTimeout(() => controller.abort("stop_single_prompt"), 15);
    const exitCode = await pending;
    expect(exitCode).toBe(130);
    expect(fetchSignal?.aborted).toBe(true);
    expect(cancelIo.getStderr()).toContain("Request cancelled.");
    expect(cancelIo.getStderr()).not.toContain(FAKE_GROQ_KEY);

    // 2. Hostile escape sequences in streamed assistant response are stripped before terminal output
    const safeIo = createTestIO();
    const hostileGroqFetch: FetchLike = async () =>
      createGroqSseResponse("openai/gpt-oss-120b", [
        "Clean \x1b[2J\x1b]52;c;cHduZWQ=\x07",
        "output!\x1b[31m",
      ]);

    const safeCode = await startCli(["-p", "Test sanitization"], {
      env: { GROQ_API_KEY: FAKE_GROQ_KEY },
      io: safeIo.io,
      capabilities: { isTTY: false, columns: 80, colorLevel: "none", unicode: false },
      groqFetch: hostileGroqFetch,
    });

    expect(safeCode).toBe(0);
    expect(safeIo.getStdout()).toBe("Clean output!\n");
    expect(safeIo.getStdout()).not.toContain("\x1b");
  });
});
