import type { JsonObject } from "../core/messages.js";
import type { ToolExecutionResult } from "./types.js";

export type ToolLifecycleEvent =
  | {
      readonly type: "tool_start";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly arguments: JsonObject;
    }
  | {
      readonly type: "tool_permission_denied";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly reason: string;
    }
  | {
      readonly type: "tool_complete";
      readonly result: ToolExecutionResult;
    };
