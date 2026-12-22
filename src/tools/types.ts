import type { z } from "zod";
import type { ToolResultContent } from "../core/messages.js";
import type { ToolErrorCode } from "./errors.js";

export type ToolRiskLevel = "read_only" | "write" | "execute";

export interface ToolExecutionContext {
  readonly toolCallId: string;
  /**
   * Cooperative cancellation signal triggered by caller abort or execution timeout.
   * Note: JavaScript cannot forcibly preempt arbitrary synchronous or non-cooperative code;
   * tools should check `signal.aborted` or listen for `"abort"` when doing async/long work.
   */
  readonly signal: AbortSignal;
  readonly workspace?: string;
}

export type ToolOutput = string | readonly ToolResultContent[];

export interface Tool<TInput = unknown> {
  readonly name: string;
  readonly description: string;
  readonly parameters: z.ZodType<TInput>;
  readonly riskLevel: ToolRiskLevel;
  /** Explicitly marks harmless built-in demonstration tools safe for demo policies. */
  readonly harmlessDemo?: boolean;
  execute(input: TInput, context: ToolExecutionContext): Promise<ToolOutput> | ToolOutput;
}

export interface RegisteredTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: z.ZodType;
  readonly riskLevel: ToolRiskLevel;
  readonly harmlessDemo: boolean;
  execute(input: unknown, context: ToolExecutionContext): Promise<ToolOutput> | ToolOutput;
}

export interface ToolExecutionResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly content: readonly ToolResultContent[];
  readonly isError: boolean;
  readonly errorCode?: ToolErrorCode;
  readonly durationMs: number;
  readonly truncated: boolean;
}

export interface DefineToolConfig<TInput> {
  readonly name: string;
  readonly description: string;
  readonly parameters: z.ZodType<TInput>;
  readonly riskLevel: ToolRiskLevel;
  readonly harmlessDemo?: boolean;
  readonly execute: (
    input: TInput,
    context: ToolExecutionContext,
  ) => Promise<ToolOutput> | ToolOutput;
}

/**
 * Helper for creating strongly typed tools where `execute`'s `input` parameter
 * is inferred automatically from the Zod `parameters` schema.
 */
export function defineTool<TInput>(config: DefineToolConfig<TInput>): Tool<TInput> {
  return {
    name: config.name,
    description: config.description,
    parameters: config.parameters,
    riskLevel: config.riskLevel,
    ...(config.harmlessDemo !== undefined ? { harmlessDemo: config.harmlessDemo } : {}),
    execute: config.execute,
  };
}
