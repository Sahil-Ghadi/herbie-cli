import type { JsonObject } from "../core/messages.js";
import type { ToolRiskLevel } from "./types.js";

export type ToolPermissionDecision =
  { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

export interface ToolPermissionRequest {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly riskLevel: ToolRiskLevel;
  readonly harmlessDemo: boolean;
  readonly arguments: JsonObject;
}

export type ToolPermissionHandler = (
  request: ToolPermissionRequest,
) => ToolPermissionDecision | Promise<ToolPermissionDecision>;

/**
 * Default fail-closed permission handler: denies every tool execution unless
 * explicitly authorized by a more permissive policy.
 */
export const denyAllPermissionHandler: ToolPermissionHandler = (request) => ({
  allowed: false,
  reason: `Tool "${request.toolName}" is denied by default fail-closed policy.`,
});

/**
 * Explicitly authorizes only tools designated as `harmlessDemo: true` with
 * `riskLevel: "read_only"` (optionally further restricted to an allowlist of tool names).
 * All other tools are denied.
 */
export function createHarmlessDemoPermissionHandler(
  allowedToolNames?: readonly string[],
): ToolPermissionHandler {
  const allowSet = allowedToolNames ? new Set(allowedToolNames) : undefined;

  return (request) => {
    if (!request.harmlessDemo || request.riskLevel !== "read_only") {
      return {
        allowed: false,
        reason: `Tool "${request.toolName}" (risk: ${request.riskLevel}) is not authorized under the harmless-demo policy.`,
      };
    }

    if (allowSet !== undefined && !allowSet.has(request.toolName)) {
      return {
        allowed: false,
        reason: `Tool "${request.toolName}" is not in the explicit permission allowlist.`,
      };
    }

    return { allowed: true };
  };
}

export const harmlessDemoPermissionHandler: ToolPermissionHandler =
  createHarmlessDemoPermissionHandler();

/**
 * Evaluates a permission handler with strict fail-closed semantics:
 * - Missing handler -> denied.
 * - Handler throws -> denied.
 * - Malformed/missing decision -> denied.
 */
export async function authorizeToolExecution(
  handler: ToolPermissionHandler | undefined,
  request: ToolPermissionRequest,
): Promise<ToolPermissionDecision> {
  if (handler === undefined) {
    return {
      allowed: false,
      reason: `No permission handler configured for tool "${request.toolName}" (fail-closed policy).`,
    };
  }

  try {
    const decision = await handler(request);
    if (
      typeof decision !== "object" ||
      decision === null ||
      typeof decision.allowed !== "boolean"
    ) {
      return {
        allowed: false,
        reason: `Permission handler returned an invalid decision for tool "${request.toolName}" (fail-closed policy).`,
      };
    }

    if (decision.allowed) {
      return { allowed: true };
    }

    const reason =
      typeof decision.reason === "string" && decision.reason.trim().length > 0
        ? decision.reason.trim()
        : `Permission denied for tool "${request.toolName}".`;
    return { allowed: false, reason };
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      allowed: false,
      reason: `Permission check failed for tool "${request.toolName}" (fail-closed policy): ${detail}`,
    };
  }
}
