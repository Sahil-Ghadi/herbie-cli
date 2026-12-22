import { calculatorTool } from "./builtin/calculator.js";
import { echoTool } from "./builtin/echo.js";
import { getCurrentTimeTool } from "./builtin/time.js";
import { ToolRegistry } from "./registry.js";

export { calculatorTool } from "./builtin/calculator.js";
export { echoTool } from "./builtin/echo.js";
export { createGetCurrentTimeTool, getCurrentTimeTool } from "./builtin/time.js";
export { ToolError, type ToolErrorCode, type ToolErrorDetails } from "./errors.js";
export type { ToolLifecycleEvent } from "./events.js";
export {
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_TOOL_TIMEOUT_MS,
  executeToolCall,
  type ToolExecutionOptions,
  toolExecutionResultToMessage,
} from "./executor.js";
export {
  authorizeToolExecution,
  createHarmlessDemoPermissionHandler,
  denyAllPermissionHandler,
  harmlessDemoPermissionHandler,
  type ToolPermissionDecision,
  type ToolPermissionHandler,
  type ToolPermissionRequest,
} from "./permissions.js";
export { ToolRegistry, zodSchemaToProviderJsonSchema } from "./registry.js";
export {
  type DefineToolConfig,
  defineTool,
  type RegisteredTool,
  type Tool,
  type ToolExecutionContext,
  type ToolExecutionResult,
  type ToolOutput,
  type ToolRiskLevel,
} from "./types.js";

/**
 * Creates a `ToolRegistry` pre-populated with Herbie's harmless Phase 1.7
 * demonstration tools (`echo`, `calculator`, `get_current_time`).
 */
export function createBuiltinToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(echoTool);
  registry.register(calculatorTool);
  registry.register(getCurrentTimeTool);
  return registry;
}
