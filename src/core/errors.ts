import { ProviderError } from "../providers/errors.js";
import type { AccumulatedTokenUsage } from "./events.js";
import type { ConversationContext } from "./messages.js";

export type AgentErrorCode =
  | "invalid_configuration"
  | "concurrent_run"
  | "aborted"
  | "max_iterations"
  | "max_tool_calls"
  | "repeated_tool_call"
  | "provider_error"
  | "stream_interrupted"
  | "unknown";

export interface AgentErrorInit {
  readonly code: AgentErrorCode;
  /**
   * Whether the failure is recoverable (the session remains usable and the
   * user may retry, rephrase, or adjust inputs) versus terminal for the
   * current request/configuration.
   */
  readonly recoverable?: boolean;
  readonly iterations?: number;
  readonly totalToolCalls?: number;
  readonly usage?: AccumulatedTokenUsage;
  readonly context?: ConversationContext;
  readonly cause?: unknown;
}

export interface AgentErrorDetails extends AgentErrorInit {
  readonly recoverable: boolean;
}

function inferRecoverable(code: AgentErrorCode, cause: unknown): boolean {
  switch (code) {
    case "aborted":
    case "concurrent_run":
    case "stream_interrupted":
    case "max_iterations":
    case "max_tool_calls":
    case "repeated_tool_call":
      return true;

    case "provider_error":
      return cause instanceof ProviderError ? cause.details.retryable : false;

    case "invalid_configuration":
    case "unknown":
      return false;
  }
}

export class AgentError extends Error {
  readonly details: AgentErrorDetails;

  constructor(message: string, details: AgentErrorInit) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "AgentError";
    this.details = {
      ...details,
      recoverable: details.recoverable ?? inferRecoverable(details.code, details.cause),
    };
  }

  get isRecoverable(): boolean {
    return this.details.recoverable;
  }
}
