import type { ToolCall, ToolResultContent, ToolResultMessage } from "../core/messages.js";
import { redactCredentials } from "../providers/shared/http.js";
import { ToolError, type ToolErrorCode } from "./errors.js";
import type { ToolLifecycleEvent } from "./events.js";
import { authorizeToolExecution, type ToolPermissionHandler } from "./permissions.js";
import type { ToolRegistry } from "./registry.js";
import type { ToolExecutionContext, ToolExecutionResult, ToolOutput } from "./types.js";

export const DEFAULT_TOOL_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_OUTPUT_CHARS = 16_000;

export interface ToolExecutionOptions {
  readonly registry: ToolRegistry;
  /**
   * Permission handler evaluated prior to execution.
   * When omitted, execution fails closed (denied).
   */
  readonly permissionHandler?: ToolPermissionHandler;
  readonly timeoutMs?: number;
  readonly maxOutputChars?: number;
  readonly signal?: AbortSignal;
  readonly workspace?: string;
  readonly redactSecrets?: readonly string[];
  readonly onEvent?: (event: ToolLifecycleEvent) => void;
}

function normalizeAndBoundOutput(
  rawOutput: ToolOutput,
  maxOutputChars: number,
  secrets: readonly string[],
): { readonly content: readonly ToolResultContent[]; readonly truncated: boolean } {
  const blocks: readonly ToolResultContent[] =
    typeof rawOutput === "string" ? [{ type: "text", text: rawOutput }] : rawOutput;

  const limit =
    Number.isFinite(maxOutputChars) && maxOutputChars > 0
      ? Math.floor(maxOutputChars)
      : DEFAULT_MAX_OUTPUT_CHARS;

  const bounded: ToolResultContent[] = [];
  let remaining = limit;
  let truncated = false;

  for (const block of blocks) {
    if (block.type !== "text") {
      bounded.push(block);
      continue;
    }

    const sanitizedText = redactCredentials(block.text, secrets);

    if (remaining <= 0) {
      if (sanitizedText.length > 0) {
        truncated = true;
      }
      continue;
    }

    if (sanitizedText.length <= remaining) {
      bounded.push({ type: "text", text: sanitizedText });
      remaining -= sanitizedText.length;
    } else {
      truncated = true;
      const suffix = `\n...[truncated: output exceeded ${limit} characters]`;
      const sliceLength = Math.max(0, remaining - suffix.length);
      const clipped =
        sliceLength > 0
          ? `${sanitizedText.slice(0, sliceLength)}${suffix}`
          : suffix.slice(0, remaining);
      bounded.push({ type: "text", text: clipped });
      remaining = 0;
    }
  }

  if (bounded.length === 0) {
    bounded.push({ type: "text", text: "" });
  }

  return { content: bounded, truncated };
}

function createErrorResult(
  toolCallId: string,
  toolName: string,
  errorCode: ToolErrorCode,
  message: string,
  startedAt: number,
  maxOutputChars: number,
  secrets: readonly string[],
): ToolExecutionResult {
  const { content, truncated } = normalizeAndBoundOutput(message, maxOutputChars, secrets);
  return {
    toolCallId,
    toolName,
    content,
    isError: true,
    errorCode,
    durationMs: Math.max(0, Date.now() - startedAt),
    truncated,
  };
}

function formatZodIssues(
  issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[],
): string {
  return issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "<root>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

/**
 * Executes a single validated `ToolCall` with fail-closed permissions, Zod input validation,
 * bounded output, cooperative `AbortSignal` cancellation, and configurable timeouts.
 *
 * Cooperative cancellation limitation:
 * JavaScript runs on a single event loop and cannot forcibly terminate arbitrary
 * synchronous or non-cooperative code inside a tool's `execute()` function. When a
 * timeout or caller abort fires, `context.signal` is aborted immediately and
 * `executeToolCall` settles promptly with an `aborted` or `timeout` result so the
 * host runtime regains control.
 */
export async function executeToolCall(
  call: ToolCall,
  options: ToolExecutionOptions,
): Promise<ToolExecutionResult> {
  const startedAt = Date.now();
  const secrets = options.redactSecrets ?? [];
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  const finalize = (result: ToolExecutionResult): ToolExecutionResult => {
    options.onEvent?.({ type: "tool_complete", result });
    return result;
  };

  // 1. Never execute incomplete tool calls (e.g., missing ID/name or malformed/truncated arguments).
  const toolCallId = call.id.trim();
  const toolName = call.name.trim();
  if (toolCallId.length === 0 || toolName.length === 0) {
    return finalize(
      createErrorResult(
        call.id,
        call.name,
        "incomplete_tool_call",
        "Incomplete tool call: both tool call ID and tool name are required.",
        startedAt,
        maxOutputChars,
        secrets,
      ),
    );
  }

  if (call.arguments.status === "invalid") {
    return finalize(
      createErrorResult(
        toolCallId,
        toolName,
        "invalid_arguments",
        `Cannot execute tool "${toolName}" because arguments are invalid or incomplete: ${call.arguments.error}`,
        startedAt,
        maxOutputChars,
        secrets,
      ),
    );
  }

  // 2. Check pre-aborted caller signal before lookup/authorization/execution.
  if (options.signal?.aborted) {
    return finalize(
      createErrorResult(
        toolCallId,
        toolName,
        "aborted",
        `Tool "${toolName}" execution cancelled before start.`,
        startedAt,
        maxOutputChars,
        secrets,
      ),
    );
  }

  // 3. Look up registered tool.
  const tool = options.registry.get(toolName);
  if (!tool) {
    return finalize(
      createErrorResult(
        toolCallId,
        toolName,
        "unknown_tool",
        `Unknown tool "${toolName}". Verify the tool name against the available tool definitions.`,
        startedAt,
        maxOutputChars,
        secrets,
      ),
    );
  }

  // 4. Validate runtime arguments with Zod.
  const parsedArgs = tool.parameters.safeParse(call.arguments.value);
  if (!parsedArgs.success) {
    const summary = formatZodIssues(parsedArgs.error.issues);
    return finalize(
      createErrorResult(
        toolCallId,
        toolName,
        "invalid_arguments",
        `Invalid arguments for tool "${toolName}": ${summary}`,
        startedAt,
        maxOutputChars,
        secrets,
      ),
    );
  }

  // 5. Authorize via fail-closed permission handler.
  const decision = await authorizeToolExecution(options.permissionHandler, {
    toolCallId,
    toolName,
    riskLevel: tool.riskLevel,
    harmlessDemo: tool.harmlessDemo,
    arguments: call.arguments.value,
  });

  if (!decision.allowed) {
    const sanitizedReason = redactCredentials(decision.reason, secrets);
    options.onEvent?.({
      type: "tool_permission_denied",
      toolCallId,
      toolName,
      reason: sanitizedReason,
    });

    return finalize(
      createErrorResult(
        toolCallId,
        toolName,
        "permission_denied",
        `Permission denied for tool "${toolName}": ${sanitizedReason}`,
        startedAt,
        maxOutputChars,
        secrets,
      ),
    );
  }

  // Re-check cancellation after async permission authorization before starting execution.
  if (options.signal?.aborted) {
    return finalize(
      createErrorResult(
        toolCallId,
        toolName,
        "aborted",
        `Tool "${toolName}" execution cancelled before start.`,
        startedAt,
        maxOutputChars,
        secrets,
      ),
    );
  }

  // 6. Execute with cooperative AbortSignal and configurable timeout.
  options.onEvent?.({
    type: "tool_start",
    toolCallId,
    toolName,
    arguments: call.arguments.value,
  });

  const controller = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;

  const racePromises: Promise<never>[] = [];

  if (options.signal !== undefined) {
    const callerSignal = options.signal;
    racePromises.push(
      new Promise<never>((_resolve, reject) => {
        onCallerAbort = () => {
          abortedByCaller = true;
          controller.abort(callerSignal.reason ?? new Error("Tool execution cancelled."));
          reject(
            new ToolError(`Tool "${toolName}" execution was cancelled.`, {
              code: "aborted",
              toolName,
              toolCallId,
              ...(callerSignal.reason !== undefined ? { cause: callerSignal.reason } : {}),
            }),
          );
        };
        if (callerSignal.aborted) {
          onCallerAbort();
          return;
        }
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }),
    );
  }

  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    racePromises.push(
      new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          const timeoutErr = new ToolError(`Tool "${toolName}" timed out after ${timeoutMs}ms.`, {
            code: "timeout",
            toolName,
            toolCallId,
          });
          controller.abort(timeoutErr);
          reject(timeoutErr);
        }, timeoutMs);
      }),
    );
  }

  const context: ToolExecutionContext = {
    toolCallId,
    signal: controller.signal,
    ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
  };

  const executionPromise = Promise.resolve().then(() => tool.execute(parsedArgs.data, context));

  try {
    const rawOutput =
      racePromises.length > 0
        ? await Promise.race([executionPromise, ...racePromises])
        : await executionPromise;

    const { content, truncated } = normalizeAndBoundOutput(rawOutput, maxOutputChars, secrets);
    return finalize({
      toolCallId,
      toolName,
      content,
      isError: false,
      durationMs: Math.max(0, Date.now() - startedAt),
      truncated,
    });
  } catch (error: unknown) {
    // Prevent unhandled rejections if the tool settles after timeout/abort won the race.
    void executionPromise.catch(() => {});

    if (abortedByCaller || options.signal?.aborted) {
      return finalize(
        createErrorResult(
          toolCallId,
          toolName,
          "aborted",
          `Tool "${toolName}" execution was cancelled.`,
          startedAt,
          maxOutputChars,
          secrets,
        ),
      );
    }

    if (timedOut) {
      return finalize(
        createErrorResult(
          toolCallId,
          toolName,
          "timeout",
          `Tool "${toolName}" timed out after ${timeoutMs}ms.`,
          startedAt,
          maxOutputChars,
          secrets,
        ),
      );
    }

    if (error instanceof ToolError) {
      return finalize(
        createErrorResult(
          toolCallId,
          toolName,
          error.details.code,
          error.message,
          startedAt,
          maxOutputChars,
          secrets,
        ),
      );
    }

    const detail = error instanceof Error ? error.message : String(error);
    return finalize(
      createErrorResult(
        toolCallId,
        toolName,
        "execution_error",
        `Tool "${toolName}" failed: ${detail}`,
        startedAt,
        maxOutputChars,
        secrets,
      ),
    );
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    if (options.signal !== undefined && onCallerAbort !== undefined) {
      options.signal.removeEventListener("abort", onCallerAbort);
    }
  }
}

/**
 * Converts a `ToolExecutionResult` into Herbie's immutable `ToolResultMessage`
 * with exact `toolCallId`, `toolName`, `content`, and `isError` preservation.
 */
export function toolExecutionResultToMessage(result: ToolExecutionResult): ToolResultMessage {
  return {
    role: "tool",
    toolCallId: result.toolCallId,
    toolName: result.toolName,
    content: result.content,
    isError: result.isError,
  };
}
