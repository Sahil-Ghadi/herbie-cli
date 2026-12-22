/**
 * Development-only verification script for Phase 1.7 Tool Registry & Execution Engine.
 *
 * Demonstrates tool registration, JSON Schema projection, Zod argument validation,
 * fail-closed permissions, bounded output, and execution of built-in demo tools
 * completely offline (independent of any LLM provider).
 *
 * Run (PowerShell):
 *   pnpm exec tsx scripts/verify-tools.ts
 */

import type { ToolCall } from "../src/core/messages.js";
import {
  createBuiltinToolRegistry,
  executeToolCall,
  harmlessDemoPermissionHandler,
  toolExecutionResultToMessage,
} from "../src/tools/index.js";

async function main(): Promise<void> {
  const registry = createBuiltinToolRegistry();

  process.stdout.write("=== Registered Provider Tool Definitions (JSON Schema) ===\n");
  process.stdout.write(`${JSON.stringify(registry.toProviderDefinitions(), null, 2)}\n\n`);

  const sampleCalls: readonly ToolCall[] = [
    {
      type: "tool_call",
      id: "verify_1",
      name: "echo",
      arguments: { status: "parsed", value: { text: "Herbie tool engine ready." } },
    },
    {
      type: "tool_call",
      id: "verify_2",
      name: "calculator",
      arguments: { status: "parsed", value: { operation: "multiply", a: 6, b: 7 } },
    },
    {
      type: "tool_call",
      id: "verify_3",
      name: "get_current_time",
      arguments: { status: "parsed", value: { timezone: "UTC" } },
    },
    {
      type: "tool_call",
      id: "verify_4",
      name: "calculator",
      arguments: { status: "parsed", value: { operation: "divide", a: 10, b: 0 } },
    },
    {
      type: "tool_call",
      id: "verify_5",
      name: "unknown_tool",
      arguments: { status: "parsed", value: {} },
    },
  ];

  process.stdout.write("=== Fail-Closed Check (no permission handler) ===\n");
  const firstCall = sampleCalls[0];
  if (firstCall !== undefined) {
    const denied = await executeToolCall(firstCall, { registry });
    process.stdout.write(`${JSON.stringify(toolExecutionResultToMessage(denied), null, 2)}\n\n`);
  }

  process.stdout.write("=== Authorized Harmless Demo Tool Executions ===\n");
  for (const call of sampleCalls) {
    const result = await executeToolCall(call, {
      registry,
      permissionHandler: harmlessDemoPermissionHandler,
      onEvent: (event) => {
        if (event.type === "tool_start") {
          process.stdout.write(`[event] tool_start: ${event.toolName} (${event.toolCallId})\n`);
        } else if (event.type === "tool_complete") {
          process.stdout.write(
            `[event] tool_complete: ${event.result.toolName} (isError=${event.result.isError}, ${event.result.durationMs}ms)\n`,
          );
        }
      },
    });
    process.stdout.write(`${JSON.stringify(toolExecutionResultToMessage(result), null, 2)}\n\n`);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
