import { createInterface } from "node:readline";
import type { CliSettings, ConfiguredProviders, SupportedProviderId } from "../config/settings.js";
import { AgentError } from "../core/errors.js";
import { ProviderError } from "../providers/errors.js";
import { GROQ_PROVIDER_ID } from "../providers/models.js";
import { handleSlashCommand } from "./commands.js";
import type { CliSession } from "./session.js";
import { playWordmarkIntro, renderWelcomeBanner } from "./ui/banner.js";
import { HERBIE_MASCOT_HEIGHT } from "./ui/mascot.js";
import {
  type AgentEventRenderer,
  createAgentEventRenderer,
  createLoadingIndicator,
  createProcessTerminalIO,
  formatCliError,
  formatErrorMessage,
  formatPrompt,
  formatWarningMessage,
  type TerminalIO,
} from "./ui/renderer.js";
import type { TerminalTheme } from "./ui/theme.js";

export interface ReplOptions {
  readonly session: CliSession;
  readonly settings: CliSettings;
  readonly providers: ConfiguredProviders;
  readonly workspace: string;
  readonly theme: TerminalTheme;
  readonly io?: TerminalIO;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly signal?: AbortSignal;
}

export async function runRepl(options: ReplOptions): Promise<number> {
  const { session, settings, providers, workspace, theme } = options;
  const io = options.io ?? createProcessTerminalIO();
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const prompt = formatPrompt(theme);
  const secrets = settings.groqApiKey !== undefined ? [settings.groqApiKey] : [];

  const lastModels: Record<SupportedProviderId, string> = {
    groq: settings.groqModel,
    ollama: settings.ollamaModel,
  };

  const setLastModel = (provider: SupportedProviderId, modelId: string): void => {
    lastModels[provider] = modelId;
  };

  const getLastModel = (provider: SupportedProviderId): string => lastModels[provider];

  const isTerminal = Boolean((input as { readonly isTTY?: boolean }).isTTY);
  if (isTerminal && (output as NodeJS.WriteStream).rows > HERBIE_MASCOT_HEIGHT) {
    await playWordmarkIntro(theme, (chunk) => io.write(chunk), options.signal);
  }
  const rl = createInterface({
    input,
    output,
    terminal: isTerminal,
    prompt,
  });

  const loader = createLoadingIndicator(io, theme);
  let activeAbortController: AbortController | undefined;
  let activeRenderer: AgentEventRenderer | undefined;
  let cancelledByUser = false;
  let streamClosed = false;
  let exitRequested = false;
  const pendingLines: string[] = [];
  let drainPromise: Promise<void> | undefined;

  const handleSigint = (): void => {
    if (activeAbortController !== undefined) {
      if (cancelledByUser) {
        return;
      }
      cancelledByUser = true;
      pendingLines.length = 0;
      loader.stop();
      if (activeRenderer?.hasOutput()) {
        activeRenderer.finish();
      }
      activeAbortController.abort(new Error("Cancelled by user (Ctrl+C)."));
      io.writeLine(formatWarningMessage("Request cancelled.", theme));
      return;
    }

    if (!exitRequested) {
      exitRequested = true;
      pendingLines.length = 0;
      io.writeLine(`\n${theme.muted("Exiting Herbie. Goodbye.")}`);
      rl.close();
    }
  };

  const handleExternalAbort = (): void => {
    exitRequested = true;
    pendingLines.length = 0;
    loader.stop();
    if (activeAbortController !== undefined) {
      cancelledByUser = true;
      activeAbortController.abort(options.signal?.reason ?? new Error("Session aborted."));
    }
    rl.close();
  };

  const processLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }

    if (trimmed.startsWith("/")) {
      const controller = new AbortController();
      activeAbortController = controller;
      cancelledByUser = false;

      try {
        const result = await handleSlashCommand(trimmed, {
          session,
          settings,
          providers,
          workspace,
          io,
          theme,
          signal: controller.signal,
          setLastModel,
          getLastModel,
        });

        if (result.handled && result.exit) {
          exitRequested = true;
          rl.close();
        }
      } catch (error: unknown) {
        if (!cancelledByUser) {
          io.writeError(formatErrorMessage(formatCliError(error, secrets), theme));
        }
      } finally {
        activeAbortController = undefined;
        cancelledByUser = false;
      }
      return;
    }

    const currentModel = session.getModel();
    if (currentModel.provider === GROQ_PROVIDER_ID && !providers.groq) {
      io.writeError(
        formatErrorMessage(
          "GROQ_API_KEY is not set. Add GROQ_API_KEY to .env or switch with /provider ollama.",
          theme,
        ),
      );
      return;
    }

    if (currentModel.id.trim().length === 0) {
      io.writeError(
        formatErrorMessage(
          "No model selected. Select one with /model <name> or set OLLAMA_MODEL / GROQ_MODEL.",
          theme,
        ),
      );
      return;
    }

    const controller = new AbortController();
    activeAbortController = controller;
    cancelledByUser = false;

    const renderer = createAgentEventRenderer(io, theme, { interactive: true, loader });
    activeRenderer = renderer;

    loader.start("Thinking");
    try {
      await session.run(trimmed, {
        signal: controller.signal,
        stream: settings.stream,
        onEvent: (event) => {
          renderer.handleEvent(event);
        },
      });
      renderer.finish();
    } catch (error: unknown) {
      loader.stop();
      renderer.finish();
      const isUserAborted =
        cancelledByUser &&
        ((error instanceof AgentError && error.details.code === "aborted") ||
          (error instanceof ProviderError && error.details.code === "aborted"));
      if (!isUserAborted) {
        io.writeError(formatErrorMessage(formatCliError(error, secrets), theme));
      }
    } finally {
      loader.stop();
      activeRenderer = undefined;
      activeAbortController = undefined;
      cancelledByUser = false;
    }
  };

  const drainQueue = async (): Promise<void> => {
    try {
      while (!exitRequested && pendingLines.length > 0) {
        const nextLine = pendingLines.shift();
        if (nextLine === undefined) {
          continue;
        }
        await processLine(nextLine);
        if (!streamClosed && !exitRequested) {
          rl.prompt();
        }
      }
    } finally {
      drainPromise = undefined;
    }
  };

  const onLine = (line: string): void => {
    if (exitRequested) {
      return;
    }

    pendingLines.push(line);
    if (drainPromise === undefined) {
      drainPromise = drainQueue();
    }
  };

  const attachProcessSigint = options.input === undefined;
  let resolveClosed: (() => void) | undefined;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const onClose = (): void => {
    streamClosed = true;
    loader.stop();
    if (exitRequested && activeAbortController !== undefined) {
      activeAbortController.abort(new Error("Cancelled by user (Ctrl+C)."));
    }
    resolveClosed?.();
  };

  rl.on("line", onLine);
  rl.on("SIGINT", handleSigint);
  rl.on("close", onClose);
  if (attachProcessSigint) {
    process.on("SIGINT", handleSigint);
  }
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      handleExternalAbort();
    } else {
      options.signal.addEventListener("abort", handleExternalAbort, { once: true });
    }
  }

  try {
    const model = session.getModel();
    io.writeLine(
      renderWelcomeBanner({
        provider: model.provider,
        model: model.id,
        workspace,
        theme,
      }),
    );
    io.writeLine();

    for (const warning of providers.warnings) {
      io.writeError(formatWarningMessage(warning, theme));
    }

    if (!streamClosed && !exitRequested) {
      rl.prompt();
    }

    await closedPromise;

    if (drainPromise !== undefined) {
      await drainPromise;
    }

    return 0;
  } finally {
    loader.stop();
    if (attachProcessSigint) {
      process.off("SIGINT", handleSigint);
    }
    if (options.signal !== undefined) {
      options.signal.removeEventListener("abort", handleExternalAbort);
    }
    rl.off("line", onLine);
    rl.off("SIGINT", handleSigint);
    rl.off("close", onClose);
    rl.close();
  }
}
