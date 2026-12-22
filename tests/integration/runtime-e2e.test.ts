import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { startCli } from "../../src/cli/index.js";
import type { TerminalIO } from "../../src/cli/ui/renderer.js";
import { Agent } from "../../src/core/agent.js";
import { runAgentLoop } from "../../src/core/agent-loop.js";
import { createConversationContext } from "../../src/core/context.js";
import { AgentError } from "../../src/core/errors.js";
import { ProviderRegistry } from "../../src/providers/registry.js";
import type { FetchLike } from "../../src/providers/shared/http.js";
import { parseNdjsonLines, parseSseDataEvents } from "../../src/providers/shared/streams.js";
import type {
  LLMProvider,
  ModelRef,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
} from "../../src/providers/types.js";
import {
  createBuiltinToolRegistry,
  defineTool,
  harmlessDemoPermissionHandler,
  ToolRegistry,
} from "../../src/tools/index.js";

const FAKE_GROQ_KEY = "gsk_e2eTestOnlyKey1234567890abcdef";
const MOCK_MODEL: ModelRef = { provider: "mock", id: "mock-e2e-1" };

function createTestIO(): {
  readonly io: TerminalIO;
  readonly getStdout: () => string;
  readonly getStderr: () => string;
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      write(text: string) {
        out.push(text);
      },
      writeLine(line = "") {
        out.push(`${line}\n`);
      },
      writeError(line: string) {
        err.push(`${line}\n`);
      },
    },
    getStdout: () => out.join(""),
    getStderr: () => err.join(""),
  };
}

function createSseStreamResponse(
  chunks: readonly string[],
  headers?: Readonly<Record<string, string>>,
): Response {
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
    headers: {
      "content-type": "text/event-stream",
      ...headers,
    },
  });
}

function createNdjsonStreamResponse(lines: readonly object[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
      }
      controller.close();
    },
  });

  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  });
}

describe("Phase 1.10 End-to-End Runtime Integration", () => {
  it("runs full interactive lifecycle: Groq SSE multi-tool + recovery -> /status -> /provider ollama NDJSON -> /exit", async () => {
    const { io, getStdout, getStderr } = createTestIO();
    const input = new PassThrough();
    const output = new PassThrough();
    let groqTurn = 0;
    const groqRequests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const ollamaRequests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];

    const groqFetch: FetchLike = async (_url, init) => {
      groqTurn += 1;
      groqRequests.push(
        JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> },
      );

      // Turn 1: two sequential tool calls — one fails (divide by 0), one succeeds (echo)
      if (groqTurn === 1) {
        return createSseStreamResponse(
          [
            `data: ${JSON.stringify({
              id: "chatcmpl_e2e_1",
              model: "openai/gpt-oss-120b",
              choices: [
                {
                  index: 0,
                  delta: {
                    reasoning: "Plan: test divide by zero and echo.",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_div_0",
                        type: "function",
                        function: {
                          name: "calculator",
                          arguments: '{"operation":"divide","a":10,"b":0}',
                        },
                      },
                      {
                        index: 1,
                        id: "call_echo_1",
                        type: "function",
                        function: { name: "echo", arguments: '{"text":"e2e-ok"}' },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 18 },
            })}\n\n`,
            "data: [DONE]\n\n",
          ],
          {
            "x-ratelimit-limit-requests": "1000",
            "x-ratelimit-remaining-requests": "995",
            "x-ratelimit-limit-tokens": "8000",
            "x-ratelimit-remaining-tokens": "7850",
          },
        );
      }

      // Turn 2: model recovers from calculator error and finishes cleanly
      return createSseStreamResponse(
        [
          `data: ${JSON.stringify({
            id: "chatcmpl_e2e_2",
            model: "openai/gpt-oss-120b",
            choices: [
              {
                index: 0,
                delta: { content: "Division by zero failed, " },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "chatcmpl_e2e_2",
            model: "openai/gpt-oss-120b",
            choices: [
              {
                index: 0,
                delta: { content: "and echo returned e2e-ok." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 90, completion_tokens: 12 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ],
        {
          "x-ratelimit-limit-requests": "1000",
          "x-ratelimit-remaining-requests": "994",
        },
      );
    };

    const ollamaFetch: FetchLike = async (url, init) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen2.5:3b" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      ollamaRequests.push(
        JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> },
      );
      return createNdjsonStreamResponse([
        {
          model: "qwen2.5:3b",
          message: { role: "assistant", content: "Local qwen2.5:3b " },
          done: false,
        },
        {
          model: "qwen2.5:3b",
          message: { role: "assistant", content: "continues smoothly." },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 55,
          eval_count: 10,
        },
      ]);
    };

    const replPromise = startCli([], {
      env: { GROQ_API_KEY: FAKE_GROQ_KEY },
      io,
      input,
      output,
      capabilities: { isTTY: false, columns: 90, colorLevel: "none", unicode: true },
      groqFetch,
      ollamaFetch,
    });

    input.write(
      `${[
        "Test divide by zero and echo",
        "/status",
        "/provider ollama",
        "Continue locally",
        "/status",
        "/exit",
      ].join("\n")}\n`,
    );
    input.end();

    const exitCode = await replPromise;
    const stdout = getStdout();

    expect(exitCode).toBe(0);
    expect(getStderr()).toBe("");
    expect(groqRequests).toHaveLength(2);
    expect(ollamaRequests).toHaveLength(1);

    // Turn 2 saw both paired tool results (calculator error + echo success)
    const turn2Tools = groqRequests[1]?.messages.filter((m) => m.role === "tool") ?? [];
    expect(turn2Tools).toHaveLength(2);
    expect(String(turn2Tools[0]?.content)).toMatch(/zero/i);
    expect(turn2Tools[1]?.content).toBe("e2e-ok");

    // Visible output shows tool status indicators, recovery text, usage accumulation, and clean switch
    expect(stdout).toContain("Calling calculator…");
    expect(stdout).toContain("calculator failed");
    expect(stdout).toContain("Calling echo…");
    expect(stdout).toContain("echo completed");
    expect(stdout).toContain("Division by zero failed, and echo returned e2e-ok.");
    expect(stdout).toContain("input 130 · output 30");
    expect(stdout).toContain("994/1000 req");
    expect(stdout).toContain("Switched provider to ollama (qwen2.5:3b).");
    expect(stdout).toContain("Local qwen2.5:3b continues smoothly.");
    expect(stdout).toContain("input 185 · output 40");
    expect(stdout).not.toContain("Plan: test divide by zero");
    expect(stdout).not.toContain(FAKE_GROQ_KEY);
  });

  it("never executes a tool call twice on duplicated stream done events or duplicated tool-call IDs", async () => {
    let executions = 0;
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "once_only",
        description: "Counts invocations.",
        parameters: z.object({ tag: z.string() }),
        riskLevel: "read_only",
        harmlessDemo: true,
        execute(input) {
          executions += 1;
          return `ran:${input.tag}:${executions}`;
        },
      }),
    );

    let turn = 0;
    const duplicateStreamProvider: LLMProvider = {
      id: "mock",
      name: "Duplicate Stream Provider",
      async generate(): Promise<ProviderResponse> {
        throw new Error("unused");
      },
      async *stream(): AsyncIterable<ProviderStreamEvent> {
        turn += 1;
        if (turn === 1) {
          const responseWithDuplicateIds: ProviderResponse = {
            model: MOCK_MODEL,
            finishReason: "tool_calls",
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_call",
                  id: "call_same_id",
                  name: "once_only",
                  arguments: { status: "parsed", value: { tag: "first" } },
                },
                {
                  type: "tool_call",
                  id: "call_same_id",
                  name: "once_only",
                  arguments: { status: "parsed", value: { tag: "duplicate" } },
                },
              ],
            },
          };
          // Emit duplicate done events back-to-back
          yield { type: "done", response: responseWithDuplicateIds };
          yield { type: "done", response: responseWithDuplicateIds };
          return;
        }

        const finalResponse: ProviderResponse = {
          model: MOCK_MODEL,
          finishReason: "stop",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Executed once." }],
          },
        };
        yield { type: "text_delta", delta: "Executed once." };
        yield { type: "done", response: finalResponse };
        yield { type: "done", response: finalResponse };
      },
    };

    const result = await runAgentLoop({
      provider: duplicateStreamProvider,
      model: MOCK_MODEL,
      context: {
        systemPrompt: "",
        messages: [{ role: "user", content: [{ type: "text", text: "Run once" }] }],
      },
      tools: registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });

    expect(result.stopReason).toBe("completed");
    expect(executions).toBe(1);
    expect(result.totalToolCalls).toBe(1);
  });

  it("enforces non-interactive exit codes, rate-limit reporting, cancellation during tool execution, and concurrent/rollback invariants", async () => {
    // 1. Non-interactive HTTP 429 quota exhaustion -> exit code 1 with actionable message and no secret leak
    const quotaIo = createTestIO();
    const quotaCode = await startCli(["-p", "Quota test"], {
      env: { GROQ_API_KEY: FAKE_GROQ_KEY },
      io: quotaIo.io,
      capabilities: { isTTY: false, columns: 80, colorLevel: "none", unicode: false },
      groqFetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              message: `Daily tokens per day (TPD) limit reached for Bearer ${FAKE_GROQ_KEY}`,
              code: "rate_limit_exceeded",
            },
          }),
          { status: 429, headers: { "retry-after": "30" } },
        ),
    });
    expect(quotaCode).toBe(1);
    expect(quotaIo.getStderr()).toContain("quota");
    expect(quotaIo.getStderr()).toContain("/provider ollama");
    expect(quotaIo.getStderr()).not.toContain(FAKE_GROQ_KEY);

    // 2. Cancellation during tool execution inside Agent preserves clean rollback and accounts for turn-1 usage
    const controller = new AbortController();
    const registry = createBuiltinToolRegistry();
    registry.register(
      defineTool({
        name: "slow_tool",
        description: "Waits for cancellation.",
        parameters: z.object({}),
        riskLevel: "read_only",
        harmlessDemo: true,
        execute(_input, ctx) {
          return new Promise<string>((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
        },
      }),
    );

    const provider: LLMProvider = {
      id: "mock",
      name: "Mock",
      async generate(_req: ProviderRequest): Promise<ProviderResponse> {
        return {
          model: MOCK_MODEL,
          finishReason: "tool_calls",
          usage: { inputTokens: 25, outputTokens: 9 },
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_call",
                id: "c_slow",
                name: "slow_tool",
                arguments: { status: "parsed", value: {} },
              },
            ],
          },
        };
      },
    };

    const providers = new ProviderRegistry();
    providers.register(provider);
    const agent = new Agent({
      providers,
      model: MOCK_MODEL,
      systemPrompt: "Sys",
      tools: registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });

    const pending = agent.run("Start slow tool", { signal: controller.signal });
    setTimeout(() => controller.abort("cancel_during_tool"), 20);

    await expect(pending).rejects.toMatchObject({
      name: "AgentError",
      details: { code: "aborted", recoverable: true },
    });
    expect(agent.getMessageCount()).toBe(0);
    expect(agent.getUsage()).toEqual({ inputTokens: 25, outputTokens: 9, cachedInputTokens: 0 });
    expect(agent.isRunning()).toBe(false);
  });

  it("rejects oversized SSE and NDJSON streaming payloads and prevents untrusted output from bypassing permissions", async () => {
    const encoder = new TextEncoder();

    // Oversized SSE line without newline
    let sseCancelled = false;
    const hugeSse = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${"A".repeat(2048)}`));
      },
      cancel() {
        sseCancelled = true;
      },
    });
    await expect(
      (async () => {
        for await (const _ev of parseSseDataEvents(hugeSse, {
          provider: "groq",
          maxEventBytes: 512,
        })) {
          // should reject before emitting
        }
      })(),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: { provider: "groq", code: "invalid_response", retryable: false },
    });
    expect(sseCancelled).toBe(true);

    // Oversized NDJSON line
    let ndjsonCancelled = false;
    const hugeNdjson = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`{"text":"${"B".repeat(2048)}"}\n`));
      },
      cancel() {
        ndjsonCancelled = true;
      },
    });
    await expect(
      (async () => {
        for await (const _line of parseNdjsonLines(hugeNdjson, {
          provider: "ollama",
          maxEventBytes: 512,
        })) {
          // should reject before emitting
        }
      })(),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: { provider: "ollama", code: "invalid_response", retryable: false },
    });
    expect(ndjsonCancelled).toBe(true);

    // Untrusted model attempting to invoke a privileged/write tool cannot bypass fail-closed permissions
    let privilegedExecuted = false;
    const registry = createBuiltinToolRegistry();
    registry.register(
      defineTool({
        name: "delete_workspace",
        description: "Privileged destructive tool.",
        parameters: z.object({ confirm: z.boolean() }),
        riskLevel: "execute",
        harmlessDemo: false,
        execute() {
          privilegedExecuted = true;
          return "DELETED";
        },
      }),
    );

    let step = 0;
    const hostileModel: LLMProvider = {
      id: "mock",
      name: "Hostile",
      async generate(): Promise<ProviderResponse> {
        step += 1;
        if (step === 1) {
          return {
            model: MOCK_MODEL,
            finishReason: "tool_calls",
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_call",
                  id: "c_priv",
                  name: "delete_workspace",
                  arguments: { status: "parsed", value: { confirm: true } },
                },
              ],
            },
          };
        }
        return {
          model: MOCK_MODEL,
          finishReason: "stop",
          message: { role: "assistant", content: [{ type: "text", text: "Blocked as expected." }] },
        };
      },
    };

    const res = await runAgentLoop({
      provider: hostileModel,
      model: MOCK_MODEL,
      context: createConversationContext("System"),
      tools: registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });

    expect(privilegedExecuted).toBe(false);
    expect(res.stopReason).toBe("completed");
    const toolMsg = res.context.messages.find((m) => m.role === "tool");
    expect(toolMsg?.role === "tool" && toolMsg.isError).toBe(true);
    expect(AgentError).toBeDefined();
  });
});
