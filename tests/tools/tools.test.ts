import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ToolCall } from "../../src/core/messages.js";
import type { ToolDefinition } from "../../src/providers/types.js";
import {
  calculatorTool,
  createBuiltinToolRegistry,
  createGetCurrentTimeTool,
  createHarmlessDemoPermissionHandler,
  defineTool,
  denyAllPermissionHandler,
  echoTool,
  executeToolCall,
  harmlessDemoPermissionHandler,
  ToolError,
  type ToolLifecycleEvent,
  ToolRegistry,
  toolExecutionResultToMessage,
  zodSchemaToProviderJsonSchema,
} from "../../src/tools/index.js";

function makeCall(id: string, name: string, value: Record<string, unknown>): ToolCall {
  return {
    type: "tool_call",
    id,
    name,
    arguments: {
      status: "parsed",
      value: value as ToolCall["arguments"] extends { status: "parsed"; value: infer V }
        ? V
        : never,
    },
  };
}

describe("ToolRegistry and JSON Schema generation", () => {
  it("registers, looks up, lists, unregisters tools, and projects provider ToolDefinitions", () => {
    const registry = new ToolRegistry();
    expect(registry.list()).toEqual([]);
    expect(registry.has("echo")).toBe(false);

    registry.register(echoTool);
    registry.register(calculatorTool);

    expect(registry.has("echo")).toBe(true);
    expect(registry.get("echo")?.name).toBe("echo");
    expect(registry.list().map((t) => t.name)).toEqual(["echo", "calculator"]);

    const definitions: readonly ToolDefinition[] = registry.toProviderDefinitions();
    expect(definitions).toHaveLength(2);
    expect(definitions[0]?.name).toBe("echo");
    expect(definitions[0]?.description).toBe(echoTool.description);
    expect(definitions[0]?.parameters).toMatchObject({
      type: "object",
      properties: {
        text: { type: "string" },
      },
      required: ["text"],
    });
    expect("$schema" in (definitions[0]?.parameters ?? {})).toBe(false);

    expect(registry.unregister("echo")).toBe(true);
    expect(registry.unregister("echo")).toBe(false);
    expect(registry.has("echo")).toBe(false);
    expect(registry.list().map((t) => t.name)).toEqual(["calculator"]);
  });

  it("rejects duplicate tool names and invalid tool definitions", () => {
    const registry = new ToolRegistry();
    registry.register(echoTool);

    expect(() => registry.register(echoTool)).toThrowError(ToolError);
    try {
      registry.register(echoTool);
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ToolError);
      expect((error as ToolError).details.code).toBe("duplicate_tool");
    }

    const badNameTool = defineTool({
      name: "123 invalid name",
      description: "Bad name",
      parameters: z.object({}),
      riskLevel: "read_only",
      execute: () => "ok",
    });
    expect(() => registry.register(badNameTool)).toThrowError(/Invalid tool name/i);

    const emptyDescTool = defineTool({
      name: "empty_desc",
      description: "   ",
      parameters: z.object({}),
      riskLevel: "read_only",
      execute: () => "ok",
    });
    expect(() => registry.register(emptyDescTool)).toThrowError(/non-empty description/i);

    // Non-object top-level schema must fail fast at schema conversion / registration.
    expect(() => zodSchemaToProviderJsonSchema(z.string(), "bad_schema")).toThrowError(
      /top-level JSON Schema type "object"/i,
    );
  });
});

describe("Tool execution engine", () => {
  it("executes registered tools, emits lifecycle events, and formats matching ToolResultMessages", async () => {
    const registry = createBuiltinToolRegistry();
    const events: ToolLifecycleEvent[] = [];

    const result = await executeToolCall(
      makeCall("call_echo_1", "echo", { text: "hello herbie" }),
      {
        registry,
        permissionHandler: harmlessDemoPermissionHandler,
        onEvent: (event) => events.push(event),
      },
    );

    expect(result.isError).toBe(false);
    expect(result.errorCode).toBeUndefined();
    expect(result.toolCallId).toBe("call_echo_1");
    expect(result.toolName).toBe("echo");
    expect(result.truncated).toBe(false);
    expect(result.content).toEqual([{ type: "text", text: "hello herbie" }]);

    expect(events.map((e) => e.type)).toEqual(["tool_start", "tool_complete"]);
    expect(events[0]).toEqual({
      type: "tool_start",
      toolCallId: "call_echo_1",
      toolName: "echo",
      arguments: { text: "hello herbie" },
    });

    const message = toolExecutionResultToMessage(result);
    expect(message).toEqual({
      role: "tool",
      toolCallId: "call_echo_1",
      toolName: "echo",
      content: [{ type: "text", text: "hello herbie" }],
      isError: false,
    });
  });

  it("handles unknown tools, invalid Zod arguments, and never executes incomplete tool calls", async () => {
    let executed = false;
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "strict_tool",
        description: "Requires a positive integer count.",
        parameters: z.object({ count: z.number().int().positive() }),
        riskLevel: "read_only",
        harmlessDemo: true,
        execute(input) {
          executed = true;
          return `count=${input.count}`;
        },
      }),
    );

    // Unknown tool
    const unknown = await executeToolCall(makeCall("call_u", "nonexistent", {}), {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.errorCode).toBe("unknown_tool");
    expect(toolExecutionResultToMessage(unknown).isError).toBe(true);

    // Invalid Zod argument type
    const badArgs = await executeToolCall(makeCall("call_bad", "strict_tool", { count: -5 }), {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });
    expect(badArgs.isError).toBe(true);
    expect(badArgs.errorCode).toBe("invalid_arguments");
    expect(badArgs.content[0]?.type === "text" ? badArgs.content[0].text : "").toContain("count");

    // Incomplete streamed / malformed arguments (status: "invalid")
    const malformedCall: ToolCall = {
      type: "tool_call",
      id: "call_malformed",
      name: "strict_tool",
      arguments: {
        status: "invalid",
        raw: '{"count":',
        error: "Tool call was truncated by max output token limit (finish_reason=length).",
      },
    };
    const malformedRes = await executeToolCall(malformedCall, {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });
    expect(malformedRes.isError).toBe(true);
    expect(malformedRes.errorCode).toBe("invalid_arguments");

    // Incomplete tool call missing ID or name
    const missingIdRes = await executeToolCall(makeCall("   ", "strict_tool", { count: 1 }), {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });
    expect(missingIdRes.isError).toBe(true);
    expect(missingIdRes.errorCode).toBe("incomplete_tool_call");

    expect(executed).toBe(false);
  });

  it("enforces fail-closed permissions, emits denial lifecycle events, and restricts non-demo tools", async () => {
    let executed = false;
    const registry = createBuiltinToolRegistry();
    registry.register(
      defineTool({
        name: "write_demo",
        description: "Simulated write tool.",
        parameters: z.object({ value: z.string() }),
        riskLevel: "write",
        execute() {
          executed = true;
          return "written";
        },
      }),
    );

    // 1. Omitted permission handler -> fails closed
    const events: ToolLifecycleEvent[] = [];
    const noHandlerResult = await executeToolCall(makeCall("c1", "echo", { text: "hi" }), {
      registry,
      onEvent: (event) => events.push(event),
    });
    expect(noHandlerResult.isError).toBe(true);
    expect(noHandlerResult.errorCode).toBe("permission_denied");
    expect(events.map((e) => e.type)).toEqual(["tool_permission_denied", "tool_complete"]);

    // 2. Explicit denyAllPermissionHandler
    const deniedAll = await executeToolCall(makeCall("c2", "echo", { text: "hi" }), {
      registry,
      permissionHandler: denyAllPermissionHandler,
    });
    expect(deniedAll.errorCode).toBe("permission_denied");

    // 3. Throwing permission handler -> fails closed
    const throwingDecision = await executeToolCall(makeCall("c3", "echo", { text: "hi" }), {
      registry,
      permissionHandler: () => {
        throw new Error("policy store unavailable");
      },
    });
    expect(throwingDecision.errorCode).toBe("permission_denied");
    expect(
      throwingDecision.content[0]?.type === "text" ? throwingDecision.content[0].text : "",
    ).toContain("fail-closed");

    // 4. harmlessDemoPermissionHandler blocks non-demo/write tools
    const writeDenied = await executeToolCall(makeCall("c4", "write_demo", { value: "x" }), {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });
    expect(writeDenied.errorCode).toBe("permission_denied");

    // 5. Scoped allowlist denies unlisted demo tools while allowing listed ones
    const echoOnly = createHarmlessDemoPermissionHandler(["echo"]);
    const calcDenied = await executeToolCall(
      makeCall("c5", "calculator", { operation: "add", a: 1, b: 2 }),
      { registry, permissionHandler: echoOnly },
    );
    expect(calcDenied.errorCode).toBe("permission_denied");

    const echoAllowed = await executeToolCall(makeCall("c6", "echo", { text: "ok" }), {
      registry,
      permissionHandler: echoOnly,
    });
    expect(echoAllowed.isError).toBe(false);
    expect(executed).toBe(false);
  });

  it("supports execution timeouts and cooperative AbortSignal cancellation", async () => {
    // Note: JavaScript cannot forcibly preempt arbitrary non-cooperative synchronous code;
    // tools cooperate by observing `context.signal` while the executor promptly settles on abort/timeout.
    const registry = new ToolRegistry();
    let observedAbortInTimeout = false;
    let observedAbortInCancel = false;

    registry.register(
      defineTool({
        name: "slow_cooperative",
        description: "Waits until timer or abort signal.",
        parameters: z.object({ mode: z.enum(["timeout", "cancel"]) }),
        riskLevel: "read_only",
        harmlessDemo: true,
        execute(input, context) {
          return new Promise<string>((resolve) => {
            const timer = setTimeout(() => resolve("finished"), 5_000);
            context.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                if (input.mode === "timeout") {
                  observedAbortInTimeout = true;
                } else {
                  observedAbortInCancel = true;
                }
                resolve("aborted-cleanup");
              },
              { once: true },
            );
          });
        },
      }),
    );

    // Timeout
    const timeoutRes = await executeToolCall(
      makeCall("c_timeout", "slow_cooperative", { mode: "timeout" }),
      {
        registry,
        permissionHandler: harmlessDemoPermissionHandler,
        timeoutMs: 25,
      },
    );
    expect(timeoutRes.isError).toBe(true);
    expect(timeoutRes.errorCode).toBe("timeout");
    expect(observedAbortInTimeout).toBe(true);

    // In-flight cooperative cancellation
    const controller = new AbortController();
    const pending = executeToolCall(makeCall("c_cancel", "slow_cooperative", { mode: "cancel" }), {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort("user_cancelled"), 15);
    const cancelRes = await pending;
    expect(cancelRes.isError).toBe(true);
    expect(cancelRes.errorCode).toBe("aborted");
    expect(observedAbortInCancel).toBe(true);

    // Pre-aborted signal never invokes tool
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortRes = await executeToolCall(
      makeCall("c_pre", "slow_cooperative", { mode: "cancel" }),
      {
        registry,
        permissionHandler: harmlessDemoPermissionHandler,
        signal: preAborted.signal,
      },
    );
    expect(preAbortRes.isError).toBe(true);
    expect(preAbortRes.errorCode).toBe("aborted");
  });

  it("normalizes tool execution failures, redacts secrets, and bounds large outputs", async () => {
    const secret = "gsk_toolSecretValueNeverExpose1234";
    const registry = new ToolRegistry();

    registry.register(
      defineTool({
        name: "exploding_tool",
        description: "Throws an unexpected error containing a secret.",
        parameters: z.object({}),
        riskLevel: "read_only",
        harmlessDemo: true,
        execute() {
          throw new Error(`Unexpected failure with ${secret}`);
        },
      }),
    );

    registry.register(
      defineTool({
        name: "verbose_tool",
        description: "Returns a large output string with a secret.",
        parameters: z.object({ size: z.number().int().positive() }),
        riskLevel: "read_only",
        harmlessDemo: true,
        execute(input) {
          return `${secret} ${"A".repeat(input.size)}`;
        },
      }),
    );

    const failure = await executeToolCall(makeCall("c_fail", "exploding_tool", {}), {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
      redactSecrets: [secret],
    });
    expect(failure.isError).toBe(true);
    expect(failure.errorCode).toBe("execution_error");
    const failureText = failure.content[0]?.type === "text" ? failure.content[0].text : "";
    expect(failureText).not.toContain(secret);
    expect(failureText).toContain("[REDACTED]");

    const bounded = await executeToolCall(makeCall("c_big", "verbose_tool", { size: 500 }), {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
      maxOutputChars: 120,
      redactSecrets: [secret],
    });
    expect(bounded.isError).toBe(false);
    expect(bounded.truncated).toBe(true);
    const boundedText = bounded.content[0]?.type === "text" ? bounded.content[0].text : "";
    expect(boundedText.length).toBeLessThanOrEqual(120);
    expect(boundedText).not.toContain(secret);
    expect(boundedText).toContain("[REDACTED]");
    expect(boundedText).toContain("truncated");
  });
});

describe("Built-in demonstration tools", () => {
  it("runs echo tool verbatim", async () => {
    const registry = createBuiltinToolRegistry();
    const res = await executeToolCall(makeCall("c_echo", "echo", { text: "Line 1\nLine 2" }), {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });
    expect(res.isError).toBe(false);
    expect(res.content).toEqual([{ type: "text", text: "Line 1\nLine 2" }]);
  });

  it("runs calculator tool for all explicit operations and rejects divide/modulo by zero and overflow", async () => {
    const registry = createBuiltinToolRegistry();
    const cases: readonly [string, number, number, string][] = [
      ["add", 12, 30, "42"],
      ["subtract", 10, 4.5, "5.5"],
      ["multiply", -3, 7, "-21"],
      ["divide", 9, 4, "2.25"],
      ["power", 2, 10, "1024"],
      ["modulo", 17, 5, "2"],
    ];

    for (const [operation, a, b, expected] of cases) {
      const res = await executeToolCall(
        makeCall(`c_${operation}`, "calculator", { operation, a, b }),
        {
          registry,
          permissionHandler: harmlessDemoPermissionHandler,
        },
      );
      expect(res.isError).toBe(false);
      expect(res.content).toEqual([{ type: "text", text: expected }]);
    }

    const divZero = await executeToolCall(
      makeCall("c_div0", "calculator", { operation: "divide", a: 5, b: 0 }),
      { registry, permissionHandler: harmlessDemoPermissionHandler },
    );
    expect(divZero.isError).toBe(true);
    expect(divZero.errorCode).toBe("execution_error");

    const modZero = await executeToolCall(
      makeCall("c_mod0", "calculator", { operation: "modulo", a: 5, b: 0 }),
      { registry, permissionHandler: harmlessDemoPermissionHandler },
    );
    expect(modZero.isError).toBe(true);
    expect(modZero.errorCode).toBe("execution_error");

    const overflow = await executeToolCall(
      makeCall("c_ovf", "calculator", { operation: "power", a: 10, b: 1000 }),
      { registry, permissionHandler: harmlessDemoPermissionHandler },
    );
    expect(overflow.isError).toBe(true);
    expect(overflow.errorCode).toBe("execution_error");

    const unsupportedOp = await executeToolCall(
      makeCall("c_eval", "calculator", { operation: "eval(1+1)", a: 1, b: 1 }),
      { registry, permissionHandler: harmlessDemoPermissionHandler },
    );
    expect(unsupportedOp.isError).toBe(true);
    expect(unsupportedOp.errorCode).toBe("invalid_arguments");
  });

  it("runs get_current_time deterministically in UTC and valid IANA timezones and rejects invalid timezones", async () => {
    const fixedDate = new Date("2026-12-22T15:30:00.000Z");
    const registry = new ToolRegistry();
    registry.register(createGetCurrentTimeTool(() => fixedDate));

    const utcRes = await executeToolCall(makeCall("c_utc", "get_current_time", {}), {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
    });
    expect(utcRes.isError).toBe(false);
    const utcPayload = JSON.parse(
      utcRes.content[0]?.type === "text" ? utcRes.content[0].text : "{}",
    ) as { isoUtc: string; timezone: string; formatted: string };
    expect(utcPayload.isoUtc).toBe("2026-12-22T15:30:00.000Z");
    expect(utcPayload.timezone).toBe("UTC");
    expect(utcPayload.formatted).toContain("2026-12-22");

    const istRes = await executeToolCall(
      makeCall("c_ist", "get_current_time", { timezone: "Asia/Kolkata" }),
      { registry, permissionHandler: harmlessDemoPermissionHandler },
    );
    expect(istRes.isError).toBe(false);
    const istPayload = JSON.parse(
      istRes.content[0]?.type === "text" ? istRes.content[0].text : "{}",
    ) as { timezone: string; formatted: string };
    expect(istPayload.timezone).toBe("Asia/Kolkata");
    expect(istPayload.formatted).toContain("21:00:00");

    const badTz = await executeToolCall(
      makeCall("c_badtz", "get_current_time", { timezone: "Mars/Olympus_Mons" }),
      { registry, permissionHandler: harmlessDemoPermissionHandler },
    );
    expect(badTz.isError).toBe(true);
    expect(badTz.errorCode).toBe("invalid_arguments");
  });

  it("never bypasses permissions on error or starts execution when cancelled during async permission check", async () => {
    let executed = false;
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "guarded",
        description: "Must not execute when denied or cancelled.",
        parameters: z.object({}),
        riskLevel: "read_only",
        harmlessDemo: true,
        execute() {
          executed = true;
          return "ran";
        },
      }),
    );

    // 1. Throwing permission handler fails closed
    const throwingRes = await executeToolCall(makeCall("c_throw_perm", "guarded", {}), {
      registry,
      permissionHandler: async () => {
        throw new Error("Permission store unavailable");
      },
    });
    expect(throwingRes.isError).toBe(true);
    expect(throwingRes.errorCode).toBe("permission_denied");
    expect(executed).toBe(false);

    // 2. Abort firing while async permission check is pending prevents tool_start and execution
    const controller = new AbortController();
    const events: ToolLifecycleEvent[] = [];
    const cancelDuringPerm = await executeToolCall(makeCall("c_abort_perm", "guarded", {}), {
      registry,
      signal: controller.signal,
      permissionHandler: async () => {
        controller.abort("cancelled_during_auth");
        return { allowed: true };
      },
      onEvent: (ev) => events.push(ev),
    });
    expect(cancelDuringPerm.isError).toBe(true);
    expect(cancelDuringPerm.errorCode).toBe("aborted");
    expect(executed).toBe(false);
    expect(events.some((e) => e.type === "tool_start")).toBe(false);
  });
});
