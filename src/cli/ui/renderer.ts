import type { SupportedProviderId } from "../../config/settings.js";
import { AgentError } from "../../core/errors.js";
import type { AgentEvent } from "../../core/events.js";
import type { AssistantMessage } from "../../core/messages.js";
import { formatVersionBanner } from "../../index.js";
import { ProviderError } from "../../providers/errors.js";
import { redactCredentials } from "../../providers/shared/http.js";
import type { ProviderStreamEvent } from "../../providers/types.js";
import { ToolError } from "../../tools/errors.js";
import { formatWorkspacePath } from "./banner.js";
import type { TerminalTheme } from "./theme.js";

export interface TerminalTextSanitizer {
  push(chunk: string): string;
  flush(): string;
}

const MAX_CSI_LENGTH = 256;
const MAX_STRING_SEQUENCE_LENGTH = 4096;

/**
 * Stateful streaming sanitizer that strips malicious ANSI/VT escape sequences
 * (CSI, OSC, DCS/SOS/PM/APC, 8-bit C1 sequences) and dangerous C0/C1 control
 * characters (BEL, BS, CR, NUL, DEL) across arbitrarily split chunks while
 * preserving safe UTF-8 text, `\n`, and `\t`.
 */
export function createTerminalTextSanitizer(): TerminalTextSanitizer {
  type State =
    "normal" | "esc" | "esc_intermediate" | "csi" | "osc" | "osc_esc" | "st_string" | "st_esc";

  let state: State = "normal";
  let sequenceLength = 0;

  function push(chunk: string): string {
    if (chunk.length === 0) {
      return "";
    }

    let out = "";

    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i] ?? "";
      const code = chunk.charCodeAt(i);

      switch (state) {
        case "normal": {
          if (code === 0x1b) {
            state = "esc";
            sequenceLength = 0;
          } else if (code === 0x9b) {
            state = "csi";
            sequenceLength = 0;
          } else if (code === 0x9d) {
            state = "osc";
            sequenceLength = 0;
          } else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
            state = "st_string";
            sequenceLength = 0;
          } else if (code === 0x0a || code === 0x09) {
            out += ch;
          } else if (
            code === 0x0d ||
            code < 0x20 ||
            code === 0x7f ||
            (code >= 0x80 && code <= 0x9f)
          ) {
            // Drop CR (prevents line-overwrite spoofing) and C0/C1 control characters.
          } else {
            out += ch;
          }
          break;
        }

        case "esc": {
          if (ch === "[") {
            state = "csi";
            sequenceLength = 0;
          } else if (ch === "]") {
            state = "osc";
            sequenceLength = 0;
          } else if (ch === "P" || ch === "X" || ch === "^" || ch === "_") {
            state = "st_string";
            sequenceLength = 0;
          } else if (code >= 0x20 && code <= 0x2f) {
            state = "esc_intermediate";
            sequenceLength = 1;
          } else {
            // Single-character ESC sequence (or invalid byte): drop and return to normal.
            state = "normal";
          }
          break;
        }

        case "esc_intermediate": {
          sequenceLength += 1;
          if (code >= 0x20 && code <= 0x2f && sequenceLength < MAX_CSI_LENGTH) {
            // Continue consuming intermediate bytes.
          } else {
            state = "normal";
          }
          break;
        }

        case "csi": {
          sequenceLength += 1;
          if (code >= 0x40 && code <= 0x7e) {
            state = "normal";
          } else if (sequenceLength >= MAX_CSI_LENGTH || !(code >= 0x20 && code <= 0x3f)) {
            state = "normal";
          }
          break;
        }

        case "osc": {
          sequenceLength += 1;
          if (code === 0x07 || code === 0x9c || sequenceLength >= MAX_STRING_SEQUENCE_LENGTH) {
            state = "normal";
          } else if (code === 0x1b) {
            state = "osc_esc";
          }
          break;
        }

        case "osc_esc": {
          if (ch === "\\") {
            state = "normal";
          } else if (code === 0x1b) {
            state = "esc";
            sequenceLength = 0;
          } else {
            state = "normal";
          }
          break;
        }

        case "st_string": {
          sequenceLength += 1;
          if (code === 0x9c || sequenceLength >= MAX_STRING_SEQUENCE_LENGTH) {
            state = "normal";
          } else if (code === 0x1b) {
            state = "st_esc";
          }
          break;
        }

        case "st_esc": {
          if (ch === "\\") {
            state = "normal";
          } else if (code === 0x1b) {
            state = "esc";
            sequenceLength = 0;
          } else {
            state = "st_string";
          }
          break;
        }
      }
    }

    return out;
  }

  function flush(): string {
    state = "normal";
    sequenceLength = 0;
    return "";
  }

  return { push, flush };
}

/**
 * Strips ANSI/VT escape sequences and unsafe control characters from untrusted
 * text before writing it to the terminal.
 */
export function sanitizeTerminalText(text: string): string {
  const sanitizer = createTerminalTextSanitizer();
  return `${sanitizer.push(text)}${sanitizer.flush()}`;
}

export interface TerminalIO {
  write(text: string): void;
  writeLine(line?: string): void;
  writeError(line: string): void;
}

export function createProcessTerminalIO(): TerminalIO {
  return {
    write(text: string): void {
      process.stdout.write(text);
    },
    writeLine(line = ""): void {
      process.stdout.write(`${line}\n`);
    },
    writeError(line: string): void {
      process.stderr.write(`${line}\n`);
    },
  };
}

export function formatPrompt(theme: TerminalTheme): string {
  return `${theme.accentBold(theme.symbols.prompt)} `;
}

export function formatSuccessMessage(message: string, theme: TerminalTheme): string {
  return `${theme.success(theme.symbols.success)} ${message}`;
}

export function formatWarningMessage(message: string, theme: TerminalTheme): string {
  return `${theme.warning(theme.symbols.warning)} ${theme.warning(message)}`;
}

export function formatErrorMessage(message: string, theme: TerminalTheme): string {
  return `${theme.error(theme.symbols.error)} ${theme.error(message)}`;
}

export function formatInfoMessage(message: string, theme: TerminalTheme): string {
  return `${theme.muted(theme.symbols.bullet)} ${theme.muted(message)}`;
}

/**
 * Extracts only user-facing text blocks from an AssistantMessage.
 * Never exposes ThinkingContent (raw reasoning) or internal ProviderMetadata.
 */
export function extractVisibleAssistantText(message: AssistantMessage): string {
  const raw = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trimEnd();
  return sanitizeTerminalText(raw);
}

export function formatAssistantResponse(
  message: AssistantMessage,
  theme: TerminalTheme,
  interactive: boolean,
): string {
  const visibleText = extractVisibleAssistantText(message);
  if (visibleText.length > 0) {
    return interactive ? `\n${visibleText}\n` : visibleText;
  }

  const toolCalls = message.content.filter((block) => block.type === "tool_call");
  if (toolCalls.length > 0) {
    const names = toolCalls.map((call) => sanitizeTerminalText(call.name)).join(", ");
    const notice = `Model requested tool call(s) (${names}), but tool execution is not enabled for this request.`;
    return interactive ? `\n${formatWarningMessage(notice, theme)}\n` : notice;
  }

  const emptyNotice = "(Empty response from model.)";
  return interactive ? `\n${theme.muted(emptyNotice)}\n` : emptyNotice;
}

export interface LoadingIndicator {
  start(label?: string): void;
  stop(): void;
}

export interface StreamTextRendererOptions {
  readonly interactive: boolean;
  readonly loader?: LoadingIndicator;
}

export interface StreamTextRenderer {
  handleEvent(event: ProviderStreamEvent): void;
  finish(): void;
  hasOutput(): boolean;
}

/**
 * Renders ProviderStreamEvent deltas progressively to the terminal:
 * - Clears the loading indicator on the first visible text delta.
 * - Never renders ThinkingContent, raw reasoning deltas, tool_call deltas, or internal metadata.
 * - Prevents duplicate printing when the final `done` event arrives.
 */
export function createStreamTextRenderer(
  io: TerminalIO,
  theme: TerminalTheme,
  options: StreamTextRendererOptions,
): StreamTextRenderer {
  const { interactive, loader } = options;
  const sanitizer = createTerminalTextSanitizer();
  let streamedAnyText = false;
  let wroteFinalMessage = false;
  let endsWithNewline = true;
  let finished = false;

  function writeChunk(rawText: string): void {
    const text = sanitizer.push(rawText);
    if (text.length === 0) {
      return;
    }
    if (!streamedAnyText) {
      loader?.stop();
      if (interactive) {
        io.write("\n");
      }
      streamedAnyText = true;
    }
    io.write(text);
    endsWithNewline = text.endsWith("\n");
  }

  function finish(): void {
    loader?.stop();
    sanitizer.flush();
    if (finished) {
      return;
    }
    finished = true;

    if (streamedAnyText) {
      if (!endsWithNewline) {
        io.write("\n");
        endsWithNewline = true;
      }
      if (interactive) {
        io.write("\n");
      }
    }
  }

  function handleEvent(event: ProviderStreamEvent): void {
    switch (event.type) {
      case "text_delta":
        writeChunk(event.delta);
        break;

      case "thinking_delta":
      case "tool_call_delta":
      case "usage":
        // Raw reasoning, partial tool-call JSON, and usage deltas stay hidden during streaming.
        break;

      case "done":
        loader?.stop();
        if (streamedAnyText) {
          finish();
        } else if (!wroteFinalMessage) {
          wroteFinalMessage = true;
          finished = true;
          io.writeLine(formatAssistantResponse(event.response.message, theme, interactive));
        }
        break;
    }
  }

  return {
    handleEvent,
    finish,
    hasOutput: () => streamedAnyText || wroteFinalMessage,
  };
}

export interface AgentEventRenderer {
  handleEvent(event: AgentEvent): void;
  finish(): void;
  hasOutput(): boolean;
}

/**
 * Renders autonomous `AgentEvent` streams progressively:
 * - Clears spinner on first visible text delta or tool indicator.
 * - Shows compact tool execution status (`Calling <tool>...`, `✓ <tool> completed`, `✕ <tool> failed`).
 * - Never displays raw reasoning, sensitive tool arguments, or internal provider metadata.
 * - Prevents duplicate text printing when `assistant_message` follows streamed `text_delta`s.
 */
export function createAgentEventRenderer(
  io: TerminalIO,
  theme: TerminalTheme,
  options: StreamTextRendererOptions,
): AgentEventRenderer {
  const { interactive, loader } = options;
  const sanitizer = createTerminalTextSanitizer();
  let wroteAnyOutput = false;
  let wroteToolBlock = false;
  let streamedTextInTurn = false;
  let lastBlockWasTool = false;
  let endsWithNewline = true;
  let finished = false;
  const deniedToolCallIds = new Set<string>();

  function ensureFreshLine(): void {
    if (!endsWithNewline) {
      io.write("\n");
      endsWithNewline = true;
    }
  }

  function writeText(text: string): void {
    if (text.length === 0) {
      return;
    }
    loader?.stop();
    if (!wroteAnyOutput) {
      if (interactive) {
        io.write("\n");
      }
      wroteAnyOutput = true;
    } else if (lastBlockWasTool) {
      ensureFreshLine();
      io.write("\n");
      lastBlockWasTool = false;
    }

    io.write(text);
    endsWithNewline = text.endsWith("\n");
  }

  function writeToolLine(line: string): void {
    loader?.stop();
    sanitizer.flush();
    if (!wroteAnyOutput) {
      if (interactive) {
        io.write("\n");
      }
      wroteAnyOutput = true;
    } else if (!lastBlockWasTool) {
      ensureFreshLine();
      if (interactive) {
        io.write("\n");
      }
    } else {
      ensureFreshLine();
    }

    io.writeLine(line);
    endsWithNewline = true;
    wroteToolBlock = true;
    lastBlockWasTool = true;
  }

  function finish(): void {
    loader?.stop();
    sanitizer.flush();
    if (finished) {
      return;
    }
    finished = true;

    if (wroteAnyOutput) {
      ensureFreshLine();
      if (interactive) {
        io.write("\n");
      }
    }
  }

  function handleEvent(event: AgentEvent): void {
    switch (event.type) {
      case "run_start":
        break;

      case "turn_start":
        sanitizer.flush();
        streamedTextInTurn = false;
        break;

      case "text_delta": {
        const safeDelta = sanitizer.push(event.delta);
        if (safeDelta.length > 0) {
          streamedTextInTurn = true;
          writeText(safeDelta);
        }
        break;
      }

      case "thinking_delta":
      case "tool_call_delta":
        // Never print raw reasoning or partial/sensitive tool-call arguments.
        break;

      case "assistant_message":
        sanitizer.flush();
        if (!event.streamed || !streamedTextInTurn) {
          const visible = extractVisibleAssistantText(event.message);
          if (visible.length > 0) {
            writeText(visible);
          }
        }
        break;

      case "tool_start": {
        const ellipsis = theme.capabilities.unicode ? "…" : "...";
        const safeName = sanitizeTerminalText(event.toolName);
        writeToolLine(`  ${theme.muted(`Calling ${safeName}${ellipsis}`)}`);
        break;
      }

      case "tool_permission_denied": {
        deniedToolCallIds.add(event.toolCallId);
        const safeName = sanitizeTerminalText(event.toolName);
        writeToolLine(
          `  ${theme.warning(theme.symbols.warning)} ${theme.warning(`${safeName} denied`)}`,
        );
        break;
      }

      case "tool_complete": {
        const { result } = event;
        const safeName = sanitizeTerminalText(result.toolName);
        if (!result.isError) {
          writeToolLine(`  ${theme.success(theme.symbols.success)} ${safeName} completed`);
        } else if (!deniedToolCallIds.has(result.toolCallId)) {
          writeToolLine(
            `  ${theme.error(theme.symbols.error)} ${theme.error(`${safeName} failed`)}`,
          );
        }
        loader?.start("Thinking");
        break;
      }

      case "turn_end":
        break;

      case "run_end":
        loader?.stop();
        if (!wroteAnyOutput && !wroteToolBlock) {
          const fallback = formatAssistantResponse(event.result.finalMessage, theme, interactive);
          io.writeLine(fallback);
          wroteAnyOutput = true;
          endsWithNewline = true;
          finished = true;
        } else {
          finish();
        }
        break;
    }
  }

  return {
    handleEvent,
    finish,
    hasOutput: () => wroteAnyOutput,
  };
}

export function createLoadingIndicator(
  io: TerminalIO,
  theme: TerminalTheme,
  intervalMs = 80,
): LoadingIndicator {
  let timer: ReturnType<typeof setInterval> | undefined;
  let frameIndex = 0;
  let active = false;

  const shouldAnimate = theme.capabilities.isTTY && theme.capabilities.colorLevel !== "none";

  function clearLine(): void {
    io.write("\r\x1b[2K");
  }

  return {
    start(label = "Thinking"): void {
      if (!shouldAnimate || active) {
        return;
      }
      active = true;
      frameIndex = 0;

      const renderFrame = (): void => {
        const frames = theme.symbols.spinnerFrames;
        const frame = frames[frameIndex % frames.length] ?? "-";
        frameIndex += 1;
        const suffix = theme.capabilities.unicode ? "…" : "...";
        io.write(`\r\x1b[2K${theme.accent(frame)} ${theme.muted(`${label}${suffix}`)}`);
      };

      renderFrame();
      timer = setInterval(renderFrame, intervalMs);
      timer.unref?.();
    },

    stop(): void {
      if (!active) {
        return;
      }
      active = false;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      clearLine();
    },
  };
}

export function renderHelpText(theme: TerminalTheme): string {
  const pad = (label: string): string => label.padEnd(20, " ");
  const commandRow = (cmd: string, desc: string): string =>
    `  ${theme.accent(pad(cmd))}${theme.muted(desc)}`;
  const flagRow = (flag: string, desc: string): string =>
    `  ${theme.bold(pad(flag))}${theme.muted(desc)}`;

  return [
    `${theme.accentBold("HERBIE")} ${theme.muted(formatVersionBanner().replace(/^herbie\s+/i, ""))}`,
    "",
    theme.bold("Usage"),
    `  ${theme.muted("herbie [options]")}`,
    "",
    theme.bold("Options"),
    flagRow("--provider <id>", "Select provider: groq or ollama (free-only)"),
    flagRow("--model <id>", "Select model ID for the active provider"),
    flagRow("-p, --prompt <text>", "Run a single non-interactive prompt and exit"),
    flagRow("--no-stream", "Disable real-time streaming and wait for full response"),
    flagRow("-v, --version", "Print version information and exit"),
    flagRow("-h, --help", "Show this help message and exit"),
    "",
    theme.bold("Slash commands"),
    commandRow("/help", "Show available commands"),
    commandRow("/model [id]", "List or select models for the active provider"),
    commandRow("/provider [id]", "Show or switch active provider (groq | ollama)"),
    commandRow("/clear", "Clear in-memory conversation history"),
    commandRow("/status", "Show provider, model, session usage, and quota info"),
    commandRow("/exit", "Exit Herbie"),
  ].join("\n");
}

export function renderSlashHelpText(theme: TerminalTheme): string {
  const pad = (label: string): string => label.padEnd(18, " ");
  const row = (cmd: string, desc: string): string =>
    `  ${theme.accent(pad(cmd))}${theme.muted(desc)}`;

  return [
    theme.bold("Commands"),
    row("/help", "Show available commands"),
    row("/model [id]", "List or select models"),
    row("/provider [id]", "Show or switch providers (groq | ollama)"),
    row("/clear", "Clear conversation history"),
    row("/status", "Show provider, model, usage, and quota info"),
    row("/exit", "Exit Herbie"),
  ].join("\n");
}

export interface RateLimitSnapshot {
  readonly limitRequests?: string;
  readonly remainingRequests?: string;
  readonly resetRequests?: string;
  readonly limitTokens?: string;
  readonly remainingTokens?: string;
  readonly resetTokens?: string;
}

export interface StatusSnapshot {
  readonly provider: SupportedProviderId;
  readonly model: string;
  readonly workspace: string;
  readonly messageCount: number;
  readonly groqConfigured: boolean;
  readonly ollamaBaseUrl: string;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedInputTokens: number;
  };
  readonly rateLimit?: RateLimitSnapshot;
}

function formatQuotaLine(snapshot: StatusSnapshot): string {
  if (snapshot.provider === "ollama") {
    return "Local inference (no cloud API quota)";
  }

  const rl = snapshot.rateLimit;
  if (rl && (rl.remainingRequests || rl.remainingTokens)) {
    const parts: string[] = [];
    if (rl.remainingRequests) {
      const reqPart = rl.limitRequests
        ? `${rl.remainingRequests}/${rl.limitRequests} req`
        : `${rl.remainingRequests} req remaining`;
      parts.push(rl.resetRequests ? `${reqPart} (reset ${rl.resetRequests})` : reqPart);
    }
    if (rl.remainingTokens) {
      const tokPart = rl.limitTokens
        ? `${rl.remainingTokens}/${rl.limitTokens} tok`
        : `${rl.remainingTokens} tok remaining`;
      parts.push(rl.resetTokens ? `${tokPart} (reset ${rl.resetTokens})` : tokPart);
    }
    return parts.join(" · ");
  }

  return "Groq free tier (live limits: console.groq.com/settings/limits)";
}

export function renderStatusSummary(snapshot: StatusSnapshot, theme: TerminalTheme): string {
  const modelLabel =
    snapshot.model.trim().length > 0 ? sanitizeTerminalText(snapshot.model) : "(not selected)";
  const groqStatus = snapshot.groqConfigured ? "configured" : "not set";
  const maxValueWidth = Math.max(24, theme.capabilities.columns - 18);
  const workspaceDisplay = sanitizeTerminalText(
    formatWorkspacePath(snapshot.workspace, maxValueWidth),
  );
  const usageDisplay = `input ${snapshot.usage.inputTokens} · output ${snapshot.usage.outputTokens} · cached ${snapshot.usage.cachedInputTokens}`;

  const row = (label: string, value: string): string =>
    `  ${theme.muted(label.padEnd(14, " "))}${value}`;

  return [
    theme.bold("Session status"),
    row("Provider", theme.accent(snapshot.provider)),
    row("Model", theme.bold(modelLabel)),
    row("Workspace", theme.dim(workspaceDisplay)),
    row("History", `${snapshot.messageCount} messages`),
    row(
      "GROQ_API_KEY",
      snapshot.groqConfigured ? theme.success(groqStatus) : theme.warning(groqStatus),
    ),
    row("Ollama URL", theme.dim(sanitizeTerminalText(snapshot.ollamaBaseUrl))),
    row("Usage", usageDisplay),
    row("Quota", theme.muted(sanitizeTerminalText(formatQuotaLine(snapshot)))),
  ].join("\n");
}

function formatProviderError(error: ProviderError): string {
  switch (error.details.code) {
    case "authentication":
      return `${error.message} Check GROQ_API_KEY or switch to local Ollama with /provider ollama.`;

    case "rate_limit": {
      const retryHint =
        error.details.retryAfterMs !== undefined
          ? ` Retry in about ${Math.max(1, Math.ceil(error.details.retryAfterMs / 1000))}s.`
          : "";
      if (!error.details.retryable) {
        return `${error.message}${retryHint} Switch to local Ollama with /provider ollama or wait for quota reset.`;
      }
      return `${error.message}${retryHint} Wait and retry, or switch to local Ollama with /provider ollama.`;
    }

    case "network": {
      const hint =
        error.details.provider === "ollama"
          ? ' Ensure Ollama is running locally (e.g., "ollama serve").'
          : " Check your network connection and retry.";
      return `${error.message}${hint}`;
    }

    case "timeout":
      return `${error.message} Retry the request or switch to a smaller model with /model.`;

    case "model_not_found":
      return `${error.message} Use /model to view or select an available model.`;

    case "context_length":
      return `${error.message} Run /clear to reset history or send a shorter prompt.`;

    case "unsupported_feature":
      return `${error.message} Select a supported model with /model.`;

    case "invalid_response":
      return `${error.message} The provider returned an unexpected response; retry or switch models with /model.`;

    case "server_error":
      return `${error.message} Temporary provider issue; retry shortly or switch to local Ollama with /provider ollama.`;

    case "aborted":
      return error.message || "Request cancelled.";

    case "invalid_request":
    case "unknown":
      return error.message;
  }
}

function formatAgentError(error: AgentError): string {
  switch (error.details.code) {
    case "aborted":
      return "Request cancelled.";

    case "concurrent_run":
      return error.message;

    case "max_iterations":
      return `${error.message} Try narrowing the task or resetting history with /clear.`;

    case "max_tool_calls":
      return `${error.message} Try narrowing the task or resetting history with /clear.`;

    case "repeated_tool_call":
      return `${error.message} Try rephrasing the prompt or clearing context with /clear.`;

    case "provider_error":
      if (error.details.cause instanceof ProviderError) {
        return formatProviderError(error.details.cause);
      }
      return error.message;

    case "stream_interrupted":
      return `${error.message} Please retry the request.`;

    case "invalid_configuration":
    case "unknown":
      return error.message;
  }
}

function formatToolError(error: ToolError): string {
  switch (error.details.code) {
    case "permission_denied":
      return `${error.message} Tool execution is restricted by the active permission policy.`;
    case "invalid_arguments":
      return error.message;
    case "timeout":
      return `${error.message} Try a smaller input or retry.`;
    case "aborted":
      return "Tool execution cancelled.";
    default:
      return error.message;
  }
}

export function formatCliError(error: unknown, secrets: readonly string[] = []): string {
  let message: string;

  if (error instanceof ProviderError) {
    message = formatProviderError(error);
  } else if (error instanceof AgentError) {
    message = formatAgentError(error);
  } else if (error instanceof ToolError) {
    message = formatToolError(error);
  } else if (error instanceof Error) {
    message = error.message;
  } else {
    message = String(error);
  }

  return sanitizeTerminalText(redactCredentials(message, secrets));
}
