import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Agent } from "../../src/core/agent.js";
import { runAgentLoop } from "../../src/core/agent-loop.js";
import { createConversationContext } from "../../src/core/context.js";
import { AgentError } from "../../src/core/errors.js";
import type { AgentEvent } from "../../src/core/events.js";
import type { AssistantMessage, ConversationContext } from "../../src/core/messages.js";
import { ProviderError } from "../../src/providers/errors.js";
import { ProviderRegistry } from "../../src/providers/registry.js";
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

const MOCK_MODEL: ModelRef = { provider: "mock", id: "mock-1" };

function createQueuedProvider(
  responses: readonly ProviderResponse[],
  options?: { readonly streaming?: boolean },
): {
  readonly provider: LLMProvider;
  readonly requests: ProviderRequest[];
} {
  const requests: ProviderRequest[] = [];
  let index = 0;

  const nextResponse = (request: ProviderRequest): ProviderResponse => {
    requests.push(request);
    const res = responses[index];
    index += 1;
    if (!res) {
      throw new Error(`Mock provider ran out of responses at call ${index}`);
    }
    return res;
  };

  const provider: LLMProvider = {
    id: "mock",
    name: "Mock Provider",
    async generate(request: ProviderRequest): Promise<ProviderResponse> {
      return nextResponse(request);
    },
    ...(options?.streaming
      ? {
          async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
            const response = nextResponse(request);
            for (const block of response.message.content) {
              if (block.type === "thinking") {
                yield { type: "thinking_delta", delta: block.text };
              } else if (block.type === "text") {
                yield { type: "text_delta", delta: block.text };
              } else if (block.type === "tool_call") {
                yield {
                  type: "tool_call_delta",
                  index: 0,
                  id: block.id,
                  name: block.name,
                  argumentsDelta:
                    block.arguments.status === "parsed"
                      ? JSON.stringify(block.arguments.value)
                      : block.arguments.raw,
                };
              }
            }
            if (response.usage) {
              yield { type: "usage", usage: response.usage };
            }
            yield { type: "done", response };
          },
        }
      : {}),
  };

  return { provider, requests };
}

function makeAssistantResponse(
  message: AssistantMessage,
  finishReason: ProviderResponse["finishReason"] = "stop",
  usage?: ProviderResponse["usage"],
): ProviderResponse {
  return {
    model: MOCK_MODEL,
    message,
    finishReason,
    ...(usage !== undefined ? { usage } : {}),
  };
}

describe("runAgentLoop", () => {
  it("completes normally without tools for non-streaming and streaming providers without double-counting usage", async () => {
    const initialContext: ConversationContext = {
      systemPrompt: "Be helpful.",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    };

    const { provider, requests } = createQueuedProvider(
      [
        makeAssistantResponse(
          { role: "assistant", content: [{ type: "text", text: "Hello there!" }] },
          "stop",
          { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 },
        ),
      ],
      { streaming: true },
    );

    const events: AgentEvent[] = [];
    const result = await runAgentLoop({
      provider,
      model: MOCK_MODEL,
      context: initialContext,
      onEvent: (event) => events.push(event),
    });

    expect(result.stopReason).toBe("completed");
    expect(result.iterations).toBe(1);
    expect(result.totalToolCalls).toBe(0);
    // Usage emitted in both stream `usage` event and `done.response.usage` must not double-count.
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 });
    expect(result.context.messages).toHaveLength(2);
    // Initial context remains immutable.
    expect(initialContext.messages).toHaveLength(1);
    expect(requests[0]?.tools).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual([
      "run_start",
      "turn_start",
      "text_delta",
      "assistant_message",
      "turn_end",
      "run_end",
    ]);
  });

  it("executes single, multiple sequential, and multi-iteration tool calls with exact pairing and accumulated usage", async () => {
    const executionOrder: string[] = [];
    const registry = createBuiltinToolRegistry();
    registry.register(
      defineTool({
        name: "ordered_step",
        description: "Records execution order.",
        parameters: z.object({ step: z.string() }),
        riskLevel: "read_only",
        harmlessDemo: true,
        async execute(input) {
          executionOrder.push(`start:${input.step}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          executionOrder.push(`end:${input.step}`);
          return `done:${input.step}`;
        },
      }),
    );

    const { provider, requests } = createQueuedProvider([
      // Turn 1: two tool calls executed sequentially
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "call_1",
              name: "ordered_step",
              arguments: { status: "parsed", value: { step: "first" } },
            },
            {
              type: "tool_call",
              id: "call_2",
              name: "calculator",
              arguments: { status: "parsed", value: { operation: "multiply", a: 125, b: 48 } },
            },
          ],
        },
        "tool_calls",
        { inputTokens: 40, outputTokens: 20 },
      ),
      // Turn 2: follow-up tool call
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "call_3",
              name: "echo",
              arguments: { status: "parsed", value: { text: "6000 verified" } },
            },
          ],
        },
        "tool_calls",
        { inputTokens: 80, outputTokens: 15, cachedInputTokens: 25 },
      ),
      // Turn 3: final response
      makeAssistantResponse(
        {
          role: "assistant",
          content: [{ type: "text", text: "125 × 48 = 6000" }],
        },
        "stop",
        { inputTokens: 110, outputTokens: 12, cachedInputTokens: 50 },
      ),
    ]);

    const result = await runAgentLoop({
      provider,
      model: MOCK_MODEL,
      context: {
        systemPrompt: "Use tools.",
        messages: [{ role: "user", content: [{ type: "text", text: "Compute 125 * 48." }] }],
      },
      tools: registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });

    expect(executionOrder).toEqual(["start:first", "end:first"]);
    expect(result.stopReason).toBe("completed");
    expect(result.iterations).toBe(3);
    expect(result.totalToolCalls).toBe(3);
    expect(result.usage).toEqual({
      inputTokens: 230,
      outputTokens: 47,
      cachedInputTokens: 75,
    });
    expect(requests).toHaveLength(3);
    expect(requests[0]?.tools?.map((t) => t.name)).toContain("calculator");

    // Verify paired ToolResultMessages in final context
    const toolMessages = result.context.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toEqual([
      {
        role: "tool",
        toolCallId: "call_1",
        toolName: "ordered_step",
        content: [{ type: "text", text: "done:first" }],
        isError: false,
      },
      {
        role: "tool",
        toolCallId: "call_2",
        toolName: "calculator",
        content: [{ type: "text", text: "6000" }],
        isError: false,
      },
      {
        role: "tool",
        toolCallId: "call_3",
        toolName: "echo",
        content: [{ type: "text", text: "6000 verified" }],
        isError: false,
      },
    ]);
  });

  it("returns unknown tools, invalid arguments, permission denials, and tool failures to the model for recovery", async () => {
    const registry = createBuiltinToolRegistry();
    registry.register(
      defineTool({
        name: "restricted_write",
        description: "Write tool denied by harmless policy.",
        parameters: z.object({ path: z.string() }),
        riskLevel: "write",
        execute: () => "should never execute",
      }),
    );

    const { provider, requests } = createQueuedProvider([
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "c_unknown",
              name: "ghost_tool",
              arguments: { status: "parsed", value: {} },
            },
            {
              type: "tool_call",
              id: "c_bad_json",
              name: "echo",
              arguments: { status: "invalid", raw: '{"text":', error: "Unexpected EOF" },
            },
            {
              type: "tool_call",
              id: "c_bad_zod",
              name: "calculator",
              arguments: { status: "parsed", value: { operation: "add", a: "nope", b: 1 } },
            },
            {
              type: "tool_call",
              id: "c_denied",
              name: "restricted_write",
              arguments: { status: "parsed", value: { path: "a.txt" } },
            },
            {
              type: "tool_call",
              id: "c_divzero",
              name: "calculator",
              arguments: { status: "parsed", value: { operation: "divide", a: 5, b: 0 } },
            },
          ],
        },
        "tool_calls",
      ),
      makeAssistantResponse({
        role: "assistant",
        content: [{ type: "text", text: "Recovered cleanly from all tool errors." }],
      }),
    ]);

    const events: AgentEvent[] = [];
    const result = await runAgentLoop({
      provider,
      model: MOCK_MODEL,
      context: {
        systemPrompt: "Recover on errors.",
        messages: [{ role: "user", content: [{ type: "text", text: "Try tools." }] }],
      },
      tools: registry,
      permissionHandler: harmlessDemoPermissionHandler,
      onEvent: (event) => events.push(event),
    });

    expect(result.stopReason).toBe("completed");
    expect(result.iterations).toBe(2);
    expect(result.totalToolCalls).toBe(5);
    expect(events.some((e) => e.type === "tool_permission_denied")).toBe(true);

    const turn2ToolResults = requests[1]?.context.messages.filter((m) => m.role === "tool") ?? [];
    expect(turn2ToolResults).toHaveLength(5);
    expect(turn2ToolResults.every((m) => m.isError)).toBe(true);
    expect(turn2ToolResults.map((m) => m.toolCallId)).toEqual([
      "c_unknown",
      "c_bad_json",
      "c_bad_zod",
      "c_denied",
      "c_divzero",
    ]);

    // Verify fail-closed default when permissionHandler is omitted completely.
    const { provider: failClosedProvider } = createQueuedProvider([
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "c_fc",
              name: "echo",
              arguments: { status: "parsed", value: { text: "blocked" } },
            },
          ],
        },
        "tool_calls",
      ),
      makeAssistantResponse({
        role: "assistant",
        content: [{ type: "text", text: "Permission was denied." }],
      }),
    ]);

    const fcResult = await runAgentLoop({
      provider: failClosedProvider,
      model: MOCK_MODEL,
      context: {
        systemPrompt: "",
        messages: [{ role: "user", content: [{ type: "text", text: "Echo" }] }],
      },
      tools: registry,
      // No permissionHandler provided -> must fail closed!
    });
    const fcToolMsg = fcResult.context.messages.find((m) => m.role === "tool");
    expect(fcToolMsg?.role === "tool" && fcToolMsg.isError).toBe(true);
  });

  it("enforces maxIterations, maxToolCalls, and repeated identical tool-call protection with canonicalized JSON keys", async () => {
    const registry = createBuiltinToolRegistry();

    // maxIterations
    const { provider: iterProvider } = createQueuedProvider([
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "c1",
              name: "echo",
              arguments: { status: "parsed", value: { text: "1" } },
            },
          ],
        },
        "tool_calls",
      ),
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "c2",
              name: "echo",
              arguments: { status: "parsed", value: { text: "2" } },
            },
          ],
        },
        "tool_calls",
      ),
    ]);

    await expect(
      runAgentLoop({
        provider: iterProvider,
        model: MOCK_MODEL,
        context: {
          systemPrompt: "",
          messages: [{ role: "user", content: [{ type: "text", text: "loop" }] }],
        },
        tools: registry,
        permissionHandler: harmlessDemoPermissionHandler,
        maxIterations: 2,
      }),
    ).rejects.toMatchObject({
      name: "AgentError",
      details: { code: "max_iterations" },
    });

    // maxToolCalls
    const { provider: toolLimitProvider } = createQueuedProvider([
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "c1",
              name: "echo",
              arguments: { status: "parsed", value: { text: "1" } },
            },
            {
              type: "tool_call",
              id: "c2",
              name: "echo",
              arguments: { status: "parsed", value: { text: "2" } },
            },
          ],
        },
        "tool_calls",
      ),
    ]);

    await expect(
      runAgentLoop({
        provider: toolLimitProvider,
        model: MOCK_MODEL,
        context: {
          systemPrompt: "",
          messages: [{ role: "user", content: [{ type: "text", text: "limit" }] }],
        },
        tools: registry,
        permissionHandler: harmlessDemoPermissionHandler,
        maxToolCalls: 1,
      }),
    ).rejects.toMatchObject({
      name: "AgentError",
      details: { code: "max_tool_calls" },
    });

    // Repeated identical tool calls (same args with different JSON key order!)
    const { provider: repeatProvider } = createQueuedProvider([
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "r1",
              name: "calculator",
              arguments: { status: "parsed", value: { operation: "add", a: 1, b: 2 } },
            },
            {
              type: "tool_call",
              id: "r2",
              name: "calculator",
              arguments: { status: "parsed", value: { b: 2, a: 1, operation: "add" } },
            },
            {
              type: "tool_call",
              id: "r3",
              name: "calculator",
              arguments: { status: "parsed", value: { a: 1, operation: "add", b: 2 } },
            },
          ],
        },
        "tool_calls",
      ),
    ]);

    await expect(
      runAgentLoop({
        provider: repeatProvider,
        model: MOCK_MODEL,
        context: {
          systemPrompt: "",
          messages: [{ role: "user", content: [{ type: "text", text: "repeat" }] }],
        },
        tools: registry,
        permissionHandler: harmlessDemoPermissionHandler,
        maxRepeatedToolCalls: 2,
      }),
    ).rejects.toMatchObject({
      name: "AgentError",
      details: { code: "repeated_tool_call" },
    });
  });

  it("never executes tool calls on truncated (length) or content_filter responses and preserves provider metadata across turns", async () => {
    let executed = false;
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "spy",
        description: "Tracks execution.",
        parameters: z.object({}),
        riskLevel: "read_only",
        harmlessDemo: true,
        execute() {
          executed = true;
          return "ran";
        },
      }),
    );

    const { provider: lengthProvider } = createQueuedProvider([
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "c_trunc",
              name: "spy",
              arguments: { status: "parsed", value: {} },
            },
          ],
        },
        "length",
      ),
    ]);

    const lengthRes = await runAgentLoop({
      provider: lengthProvider,
      model: MOCK_MODEL,
      context: {
        systemPrompt: "",
        messages: [{ role: "user", content: [{ type: "text", text: "cut off" }] }],
      },
      tools: registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });
    expect(lengthRes.stopReason).toBe("length");
    expect(lengthRes.totalToolCalls).toBe(0);
    expect(executed).toBe(false);
    // Unexecuted tool calls from truncated responses must not be orphaned in history.
    expect(
      lengthRes.context.messages.some(
        (m) => m.role === "assistant" && m.content.some((b) => b.type === "tool_call"),
      ),
    ).toBe(false);

    const { provider: filterProvider } = createQueuedProvider([
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "c_filt",
              name: "spy",
              arguments: { status: "parsed", value: {} },
            },
          ],
        },
        "content_filter",
      ),
    ]);
    const filterRes = await runAgentLoop({
      provider: filterProvider,
      model: MOCK_MODEL,
      context: {
        systemPrompt: "",
        messages: [{ role: "user", content: [{ type: "text", text: "filtered" }] }],
      },
      tools: registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });
    expect(filterRes.stopReason).toBe("content_filter");
    expect(executed).toBe(false);

    // Provider-specific metadata preserved across tool-calling turns
    const { provider: metaProvider, requests: metaRequests } = createQueuedProvider([
      makeAssistantResponse(
        {
          role: "assistant",
          metadata: { provider: "groq", data: { responseId: "resp_1" } },
          content: [
            {
              type: "thinking",
              text: "reasoning",
              metadata: { provider: "groq", data: { sig: "opaque_sig" } },
            },
            {
              type: "tool_call",
              id: "c_meta",
              name: "spy",
              arguments: { status: "parsed", value: {} },
            },
          ],
        },
        "tool_calls",
      ),
      makeAssistantResponse({
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
      }),
    ]);

    await runAgentLoop({
      provider: metaProvider,
      model: MOCK_MODEL,
      context: {
        systemPrompt: "",
        messages: [{ role: "user", content: [{ type: "text", text: "preserve meta" }] }],
      },
      tools: registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });
    const replayedAssistant = metaRequests[1]?.context.messages[1];
    expect(replayedAssistant?.role).toBe("assistant");
    if (replayedAssistant?.role === "assistant") {
      expect(replayedAssistant.metadata).toEqual({
        provider: "groq",
        data: { responseId: "resp_1" },
      });
      expect(replayedAssistant.content[0]).toEqual({
        type: "thinking",
        text: "reasoning",
        metadata: { provider: "groq", data: { sig: "opaque_sig" } },
      });
    }
  });

  it("handles interrupted streams and AbortSignal cancellation cleanly", async () => {
    const interruptedProvider: LLMProvider = {
      id: "mock",
      name: "Interrupted Stream Provider",
      async generate() {
        throw new Error("unused");
      },
      async *stream() {
        yield { type: "text_delta", delta: "Partial" };
      },
    };

    await expect(
      runAgentLoop({
        provider: interruptedProvider,
        model: MOCK_MODEL,
        context: createConversationContext(""),
      }),
    ).rejects.toMatchObject({
      name: "AgentError",
      details: { code: "stream_interrupted" },
    });

    // Abort between sequential tool calls
    const controller = new AbortController();
    const ran: string[] = [];
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "abort_step",
        description: "Aborts after first call.",
        parameters: z.object({ id: z.string() }),
        riskLevel: "read_only",
        harmlessDemo: true,
        execute(input) {
          ran.push(input.id);
          if (input.id === "1") {
            controller.abort("stop_mid_turn");
          }
          return "ok";
        },
      }),
    );

    const { provider } = createQueuedProvider([
      makeAssistantResponse(
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "c1",
              name: "abort_step",
              arguments: { status: "parsed", value: { id: "1" } },
            },
            {
              type: "tool_call",
              id: "c2",
              name: "abort_step",
              arguments: { status: "parsed", value: { id: "2" } },
            },
          ],
        },
        "tool_calls",
      ),
    ]);

    await expect(
      runAgentLoop({
        provider,
        model: MOCK_MODEL,
        context: {
          systemPrompt: "",
          messages: [{ role: "user", content: [{ type: "text", text: "run two" }] }],
        },
        tools: registry,
        permissionHandler: harmlessDemoPermissionHandler,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      name: "AgentError",
      details: { code: "aborted" },
    });
    expect(ran).toEqual(["1"]);
  });
});

describe("Agent stateful runtime", () => {
  it("rolls back conversation history and usage on mid-run failure so no orphaned tool calls remain", async () => {
    const registry = createBuiltinToolRegistry();
    let callNum = 0;

    const flakyProvider: LLMProvider = {
      id: "mock",
      name: "Flaky Provider",
      async generate(request: ProviderRequest): Promise<ProviderResponse> {
        callNum += 1;
        if (callNum === 1) {
          return makeAssistantResponse(
            { role: "assistant", content: [{ type: "text", text: "Turn 1 OK." }] },
            "stop",
            { inputTokens: 10, outputTokens: 5 },
          );
        }
        if (callNum === 2) {
          // Turn 2 requests a tool call...
          return makeAssistantResponse(
            {
              role: "assistant",
              content: [
                {
                  type: "tool_call",
                  id: "c_orphan",
                  name: "echo",
                  arguments: { status: "parsed", value: { text: "intermediate" } },
                },
              ],
            },
            "tool_calls",
            { inputTokens: 20, outputTokens: 10 },
          );
        }
        if (callNum === 3) {
          // ...and then fails on the follow-up model call!
          throw new ProviderError("Rate limit exceeded", {
            provider: "mock",
            code: "rate_limit",
            retryable: true,
          });
        }
        // Turn 3 after failure must see ONLY clean Turn 1 history + Turn 3 user prompt.
        expect(request.context.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
        return makeAssistantResponse(
          { role: "assistant", content: [{ type: "text", text: "Turn 3 clean!" }] },
          "stop",
          { inputTokens: 15, outputTokens: 6 },
        );
      },
    };

    const providers = new ProviderRegistry();
    providers.register(flakyProvider);

    const agent = new Agent({
      providers,
      model: MOCK_MODEL,
      systemPrompt: "Sys",
      tools: registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });

    await agent.run("First question");
    expect(agent.getMessageCount()).toBe(2);
    expect(agent.getUsage()).toEqual({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 });

    await expect(agent.run("Second failing question")).rejects.toBeInstanceOf(AgentError);
    // History rolls back cleanly to Turn 1 (no orphaned tool calls!), while tokens
    // consumed before the failure (20 input, 10 output) remain accurately accounted for.
    expect(agent.getMessageCount()).toBe(2);
    expect(agent.getUsage()).toEqual({ inputTokens: 30, outputTokens: 15, cachedInputTokens: 0 });

    const final = await agent.run("Third question");
    expect(final.stopReason).toBe("completed");
    expect(agent.getMessageCount()).toBe(4);
    expect(agent.getUsage()).toEqual({ inputTokens: 45, outputTokens: 21, cachedInputTokens: 0 });
  });

  it("prevents overlapping agent runs and releases the lock after failure or cancellation", async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const slowProvider: LLMProvider = {
      id: "mock",
      name: "Slow Provider",
      async generate(request: ProviderRequest): Promise<ProviderResponse> {
        await gate;
        if (request.options?.signal?.aborted) {
          throw new ProviderError("aborted", {
            provider: "mock",
            code: "aborted",
            retryable: false,
          });
        }
        return makeAssistantResponse({
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
        });
      },
    };

    const providers = new ProviderRegistry();
    providers.register(slowProvider);
    const agent = new Agent({ providers, model: MOCK_MODEL, systemPrompt: "Sys" });

    const controller = new AbortController();
    const firstRun = agent.run("First", { signal: controller.signal });
    expect(agent.isRunning()).toBe(true);

    // Concurrent run, model switch, and history clear are all rejected while running.
    await expect(agent.run("Overlapping")).rejects.toMatchObject({
      name: "AgentError",
      details: { code: "concurrent_run", recoverable: true },
    });
    expect(() => agent.switchModel({ provider: "mock", id: "mock-2" })).toThrowError(AgentError);
    expect(() => agent.clearHistory()).toThrowError(AgentError);

    controller.abort("cancel_first");
    releaseFirst();
    await expect(firstRun).rejects.toMatchObject({
      name: "AgentError",
      details: { code: "aborted", recoverable: true },
    });
    expect(agent.isRunning()).toBe(false);

    // Agent recovers cleanly once the lock is released.
    const next = await agent.run("After cancel");
    expect(next.stopReason).toBe("completed");
  });

  it("distinguishes recoverable from terminal failures, accounts for partial stream usage, and redacts secrets", async () => {
    const secret = "gsk_agentLoopSecretKey1234567890";

    // 1. Terminal provider error (authentication / quota exhausted) -> recoverable: false
    const authFailProvider: LLMProvider = {
      id: "mock",
      name: "Auth Fail",
      async generate(): Promise<ProviderResponse> {
        throw new ProviderError("Quota exhausted", {
          provider: "groq",
          code: "rate_limit",
          retryable: false,
          statusCode: 429,
        });
      },
    };
    let caught: unknown;
    try {
      await runAgentLoop({
        provider: authFailProvider,
        model: MOCK_MODEL,
        context: createConversationContext(""),
      });
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentError);
    expect((caught as AgentError).isRecoverable).toBe(false);

    // 2. Transient provider error (retryable: true) -> recoverable: true
    const transientProvider: LLMProvider = {
      id: "mock",
      name: "Transient Fail",
      async generate(): Promise<ProviderResponse> {
        throw new ProviderError("Temporary 503", {
          provider: "groq",
          code: "server_error",
          retryable: true,
          statusCode: 503,
        });
      },
    };
    let transientCaught: unknown;
    try {
      await runAgentLoop({
        provider: transientProvider,
        model: MOCK_MODEL,
        context: createConversationContext(""),
      });
    } catch (error: unknown) {
      transientCaught = error;
    }
    expect(transientCaught).toBeInstanceOf(AgentError);
    expect((transientCaught as AgentError).isRecoverable).toBe(true);

    // 3. Partial stream usage emitted before cancellation is still accounted for on Agent
    const controller = new AbortController();
    const partialUsageStreamProvider: LLMProvider = {
      id: "mock",
      name: "Partial Usage Stream",
      async generate(): Promise<ProviderResponse> {
        throw new Error("unused");
      },
      async *stream(): AsyncIterable<ProviderStreamEvent> {
        yield { type: "text_delta", delta: "Working..." };
        yield { type: "usage", usage: { inputTokens: 33, outputTokens: 7, cachedInputTokens: 5 } };
        controller.abort("stop_after_usage");
        throw new ProviderError("aborted", {
          provider: "mock",
          code: "aborted",
          retryable: false,
        });
      },
    };

    const providers = new ProviderRegistry();
    providers.register(partialUsageStreamProvider);
    const agent = new Agent({
      providers,
      model: MOCK_MODEL,
      systemPrompt: "Sys",
      redactSecrets: [secret],
    });

    await expect(agent.run("Run with cancel", { signal: controller.signal })).rejects.toMatchObject(
      {
        name: "AgentError",
        details: {
          code: "aborted",
          recoverable: true,
          usage: { inputTokens: 33, outputTokens: 7, cachedInputTokens: 5 },
        },
      },
    );
    expect(agent.getMessageCount()).toBe(0);
    expect(agent.getUsage()).toEqual({ inputTokens: 33, outputTokens: 7, cachedInputTokens: 5 });

    // 4. Unexpected non-ProviderError redacts secrets and marks failure terminal
    const leakyProvider: LLMProvider = {
      id: "mock",
      name: "Leaky",
      async generate(): Promise<ProviderResponse> {
        throw new Error(`Crash containing ${secret}`);
      },
    };
    let secretErr: unknown;
    try {
      await runAgentLoop({
        provider: leakyProvider,
        model: MOCK_MODEL,
        context: createConversationContext(""),
        redactSecrets: [secret],
      });
    } catch (error: unknown) {
      secretErr = error;
    }
    expect(secretErr).toBeInstanceOf(AgentError);
    expect((secretErr as AgentError).isRecoverable).toBe(false);
    expect((secretErr as AgentError).message).not.toContain(secret);
    expect((secretErr as AgentError).message).toContain("[REDACTED]");

    // 5. Pre-aborted signal never calls provider
    let called = false;
    const preAbortProvider: LLMProvider = {
      id: "mock",
      name: "Never Called",
      async generate(): Promise<ProviderResponse> {
        called = true;
        return makeAssistantResponse({ role: "assistant", content: [] });
      },
    };
    const preAborted = new AbortController();
    preAborted.abort("before_start");
    await expect(
      runAgentLoop({
        provider: preAbortProvider,
        model: MOCK_MODEL,
        context: createConversationContext(""),
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ details: { code: "aborted", recoverable: true } });
    expect(called).toBe(false);
  });
});
