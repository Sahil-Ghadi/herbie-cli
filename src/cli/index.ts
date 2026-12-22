#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createConfiguredProviders, loadDotEnv, resolveCliSettings } from "../config/settings.js";
import { AgentError } from "../core/errors.js";
import { formatVersionBanner } from "../index.js";
import { ProviderError } from "../providers/errors.js";
import { GROQ_PROVIDER_ID } from "../providers/models.js";
import { OLLAMA_PROVIDER_ID } from "../providers/ollama.js";
import type { FetchLike } from "../providers/shared/http.js";
import { createBuiltinToolRegistry, createHarmlessDemoPermissionHandler } from "../tools/index.js";
import { runRepl } from "./repl.js";
import { CliSession } from "./session.js";
import {
  createAgentEventRenderer,
  createProcessTerminalIO,
  formatCliError,
  formatErrorMessage,
  renderHelpText,
  type TerminalIO,
} from "./ui/renderer.js";
import { createTheme, detectTerminalCapabilities, type TerminalCapabilities } from "./ui/theme.js";

export interface CliOutput {
  writeLine: (line: string) => void;
}

const defaultOutput: CliOutput = {
  writeLine: (line: string) => {
    process.stdout.write(`${line}\n`);
  },
};

export function runCli(
  args: readonly string[] = process.argv.slice(2),
  output: CliOutput = defaultOutput,
): number {
  if (args.includes("--version") || args.includes("-v")) {
    output.writeLine(formatVersionBanner());
    return 0;
  }

  output.writeLine(`${formatVersionBanner()} — Built for developers. Free by design.`);
  return 0;
}

export interface StartCliDependencies {
  readonly env?: NodeJS.ProcessEnv;
  readonly io?: TerminalIO;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly cwd?: string;
  readonly loadEnv?: boolean;
  readonly capabilities?: Partial<TerminalCapabilities>;
  readonly signal?: AbortSignal;
  readonly groqFetch?: FetchLike;
  readonly ollamaFetch?: FetchLike;
}

export async function startCli(
  args: readonly string[] = process.argv.slice(2),
  deps?: StartCliDependencies,
): Promise<number> {
  const io = deps?.io ?? createProcessTerminalIO();
  const workspace = deps?.cwd ?? process.cwd();
  const shouldLoadEnv = deps?.loadEnv ?? deps?.env === undefined;

  if (shouldLoadEnv) {
    loadDotEnv(workspace);
  }

  const env = deps?.env ?? process.env;
  const detected = detectTerminalCapabilities({
    env,
    ...(deps?.capabilities?.isTTY !== undefined
      ? { isTTY: deps.capabilities.isTTY }
      : deps?.output !== undefined
        ? { isTTY: Boolean((deps.output as { readonly isTTY?: boolean }).isTTY) }
        : {}),
    ...(deps?.capabilities?.columns !== undefined ? { columns: deps.capabilities.columns } : {}),
  });
  const capabilities: TerminalCapabilities = {
    isTTY: deps?.capabilities?.isTTY ?? detected.isTTY,
    columns: deps?.capabilities?.columns ?? detected.columns,
    colorLevel: deps?.capabilities?.colorLevel ?? detected.colorLevel,
    unicode: deps?.capabilities?.unicode ?? detected.unicode,
  };
  const theme = createTheme(capabilities);

  let settings: ReturnType<typeof resolveCliSettings>;
  try {
    settings = resolveCliSettings(args, env);
  } catch (error: unknown) {
    io.writeError(formatErrorMessage(formatCliError(error), theme));
    return 1;
  }

  if (settings.showVersion) {
    io.writeLine(formatVersionBanner());
    return 0;
  }

  if (settings.showHelp) {
    io.writeLine(renderHelpText(theme));
    return 0;
  }

  const secrets = settings.groqApiKey !== undefined ? [settings.groqApiKey] : [];
  const configured = createConfiguredProviders(settings, {
    ...(deps?.groqFetch !== undefined ? { groqFetch: deps.groqFetch } : {}),
    ...(deps?.ollamaFetch !== undefined ? { ollamaFetch: deps.ollamaFetch } : {}),
  });

  const tools = createBuiltinToolRegistry();
  const demoPermissionHandler = createHarmlessDemoPermissionHandler([
    "echo",
    "calculator",
    "get_current_time",
  ]);

  const session = new CliSession({
    providers: configured.registry,
    model: { provider: settings.provider, id: settings.model },
    systemPrompt: settings.systemPrompt,
    tools,
    permissionHandler: demoPermissionHandler,
    workspace,
    redactSecrets: secrets,
  });

  // Non-interactive single-prompt execution (-p / --prompt)
  if (settings.prompt !== undefined) {
    if (settings.provider === GROQ_PROVIDER_ID && !configured.groq) {
      io.writeError(
        formatErrorMessage(
          "GROQ_API_KEY is not set. Add GROQ_API_KEY to .env or pass --provider ollama.",
          theme,
        ),
      );
      return 1;
    }

    if (settings.model.trim().length === 0) {
      io.writeError(
        formatErrorMessage(
          settings.provider === OLLAMA_PROVIDER_ID
            ? "No Ollama model selected. Set OLLAMA_MODEL or pass --model <name>."
            : "No Groq model selected. Set GROQ_MODEL or pass --model <id>.",
          theme,
        ),
      );
      return 1;
    }

    const controller = new AbortController();
    const attachSigint = deps?.env === undefined;
    const onSigint = (): void => {
      controller.abort(new Error("Cancelled by user (Ctrl+C)."));
    };
    const onExternalAbort = (): void => {
      controller.abort(deps?.signal?.reason ?? new Error("Cancelled."));
    };

    if (attachSigint) {
      process.on("SIGINT", onSigint);
    }
    if (deps?.signal !== undefined) {
      if (deps.signal.aborted) {
        onExternalAbort();
      } else {
        deps.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const renderer = createAgentEventRenderer(io, theme, { interactive: false });

    try {
      await session.run(settings.prompt, {
        signal: controller.signal,
        stream: settings.stream,
        onEvent: (event) => {
          renderer.handleEvent(event);
        },
      });
      renderer.finish();
      return 0;
    } catch (error: unknown) {
      renderer.finish();
      const isAborted =
        controller.signal.aborted ||
        (error instanceof AgentError && error.details.code === "aborted") ||
        (error instanceof ProviderError && error.details.code === "aborted");
      io.writeError(formatErrorMessage(formatCliError(error, secrets), theme));
      return isAborted ? 130 : 1;
    } finally {
      if (attachSigint) {
        process.off("SIGINT", onSigint);
      }
      if (deps?.signal !== undefined) {
        deps.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  return runRepl({
    session,
    settings,
    providers: configured,
    workspace,
    theme,
    io,
    ...(deps?.input !== undefined ? { input: deps.input } : {}),
    ...(deps?.output !== undefined ? { output: deps.output } : {}),
    ...(deps?.signal !== undefined ? { signal: deps.signal } : {}),
  });
}

function isDirectExecution(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }

  try {
    return pathToFileURL(realpathSync(entryPath)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void startCli()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${formatCliError(error)}\n`);
      process.exitCode = 1;
    });
}
