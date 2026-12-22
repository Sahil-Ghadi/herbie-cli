export type ToolErrorCode =
  | "invalid_tool_definition"
  | "duplicate_tool"
  | "unknown_tool"
  | "incomplete_tool_call"
  | "invalid_arguments"
  | "permission_denied"
  | "timeout"
  | "aborted"
  | "execution_error";

export interface ToolErrorDetails {
  readonly code: ToolErrorCode;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly cause?: unknown;
}

export class ToolError extends Error {
  readonly details: ToolErrorDetails;

  constructor(message: string, details: ToolErrorDetails) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "ToolError";
    this.details = details;
  }
}
