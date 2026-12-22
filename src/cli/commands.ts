import type { CliSettings, ConfiguredProviders, SupportedProviderId } from "../config/settings.js";
import {
  GROQ_FREE_TIER_MODELS,
  GROQ_PROVIDER_ID,
  getGroqFreeTierModel,
} from "../providers/models.js";
import { isOllamaCloudModelId, OLLAMA_PROVIDER_ID } from "../providers/ollama.js";
import type { CliSession } from "./session.js";
import {
  formatCliError,
  formatErrorMessage,
  formatInfoMessage,
  formatSuccessMessage,
  formatWarningMessage,
  renderSlashHelpText,
  renderStatusSummary,
  sanitizeTerminalText,
  type TerminalIO,
} from "./ui/renderer.js";
import type { TerminalTheme } from "./ui/theme.js";

export interface SlashCommandContext {
  readonly session: CliSession;
  readonly settings: CliSettings;
  readonly providers: ConfiguredProviders;
  readonly workspace: string;
  readonly io: TerminalIO;
  readonly theme: TerminalTheme;
  readonly signal?: AbortSignal;
  readonly setLastModel: (provider: SupportedProviderId, modelId: string) => void;
  readonly getLastModel: (provider: SupportedProviderId) => string;
}

export type SlashCommandResult =
  { readonly handled: true; readonly exit: boolean } | { readonly handled: false };

function isSupportedProviderId(value: string): value is SupportedProviderId {
  return value === GROQ_PROVIDER_ID || value === OLLAMA_PROVIDER_ID;
}

function getSecrets(settings: CliSettings): readonly string[] {
  return settings.groqApiKey !== undefined ? [settings.groqApiKey] : [];
}

function toSupportedProvider(value: string): SupportedProviderId {
  return value === OLLAMA_PROVIDER_ID ? OLLAMA_PROVIDER_ID : GROQ_PROVIDER_ID;
}

async function handleModelCommand(arg: string, context: SlashCommandContext): Promise<void> {
  const { session, settings, providers, io, theme, signal, setLastModel } = context;
  const current = session.getModel();
  const secrets = getSecrets(settings);
  const activeMark = theme.accent(theme.symbols.activeMarker);

  if (arg.length === 0) {
    if (current.provider === GROQ_PROVIDER_ID) {
      io.writeLine(theme.bold("Groq free-tier models"));
      for (const model of GROQ_FREE_TIER_MODELS) {
        const isCurrent = model.id === current.id;
        const marker = isCurrent ? activeMark : " ";
        const idText = isCurrent
          ? theme.accentBold(model.id.padEnd(24, " "))
          : model.id.padEnd(24, " ");
        io.writeLine(`  ${marker} ${idText}${theme.muted(model.name)}`);
      }
      if (!providers.groq) {
        io.writeLine(
          formatWarningMessage(
            "GROQ_API_KEY is not set. Add it to .env or switch with /provider ollama.",
            theme,
          ),
        );
      }
      return;
    }

    try {
      const models = await providers.ollama.listModels(
        signal !== undefined ? { signal } : undefined,
      );
      if (models.length === 0) {
        io.writeLine(
          formatInfoMessage(
            'No local Ollama models installed. Pull one with "ollama pull <model>" and select it with /model <name>.',
            theme,
          ),
        );
        return;
      }

      io.writeLine(theme.bold("Local Ollama models"));
      for (const model of models) {
        const isCurrent = model.id === current.id;
        const marker = isCurrent ? activeMark : " ";
        const safeId = sanitizeTerminalText(model.id);
        const idText = isCurrent ? theme.accentBold(safeId) : safeId;
        io.writeLine(`  ${marker} ${idText}`);
      }
    } catch (error: unknown) {
      if (signal?.aborted) {
        throw error;
      }
      io.writeError(formatErrorMessage(formatCliError(error, secrets), theme));
    }
    return;
  }

  if (current.provider === GROQ_PROVIDER_ID) {
    const allowed = getGroqFreeTierModel(arg);
    if (!allowed) {
      const allowedIds = GROQ_FREE_TIER_MODELS.map((model) => model.id).join(", ");
      io.writeError(
        formatErrorMessage(
          `Model "${arg}" is not in the Groq free-tier catalog. Allowed models: ${allowedIds}.`,
          theme,
        ),
      );
      return;
    }

    if (!providers.groq) {
      io.writeError(
        formatErrorMessage(
          "GROQ_API_KEY is not set. Add GROQ_API_KEY to .env or switch with /provider ollama.",
          theme,
        ),
      );
      return;
    }

    const outcome = session.switchModel({ provider: GROQ_PROVIDER_ID, id: arg });
    setLastModel(GROQ_PROVIDER_ID, arg);
    io.writeLine(formatSuccessMessage(`Switched model to ${GROQ_PROVIDER_ID}/${arg}.`, theme));
    if (outcome.sanitizedMetadata) {
      io.writeLine(
        formatInfoMessage(
          "Stripped provider-specific metadata from earlier turns for model compatibility.",
          theme,
        ),
      );
    }
    return;
  }

  if (isOllamaCloudModelId(arg)) {
    io.writeError(
      formatErrorMessage(
        `Model "${arg}" is an Ollama cloud tag and is blocked under Herbie's free-only local policy.`,
        theme,
      ),
    );
    return;
  }

  const outcome = session.switchModel({ provider: OLLAMA_PROVIDER_ID, id: arg });
  setLastModel(OLLAMA_PROVIDER_ID, arg);
  io.writeLine(formatSuccessMessage(`Switched model to ${OLLAMA_PROVIDER_ID}/${arg}.`, theme));
  if (outcome.sanitizedMetadata) {
    io.writeLine(
      formatInfoMessage(
        "Stripped provider-specific metadata from earlier turns for model compatibility.",
        theme,
      ),
    );
  }
}

async function handleProviderCommand(arg: string, context: SlashCommandContext): Promise<void> {
  const { session, settings, providers, io, theme, signal, setLastModel, getLastModel } = context;
  const current = session.getModel();
  const secrets = getSecrets(settings);
  const activeMark = theme.accent(theme.symbols.activeMarker);

  if (arg.length === 0) {
    const groqMarker = current.provider === GROQ_PROVIDER_ID ? activeMark : " ";
    const ollamaMarker = current.provider === OLLAMA_PROVIDER_ID ? activeMark : " ";
    const groqStatus = providers.groq ? theme.success("configured") : theme.warning("not set");
    io.writeLine(theme.bold("Providers"));
    io.writeLine(
      `  ${groqMarker} ${GROQ_PROVIDER_ID.padEnd(10, " ")}${theme.muted("free-tier cloud")} (${groqStatus})`,
    );
    io.writeLine(
      `  ${ollamaMarker} ${OLLAMA_PROVIDER_ID.padEnd(10, " ")}${theme.muted(`local (${settings.ollamaBaseUrl})`)}`,
    );
    return;
  }

  const target = arg.toLowerCase();
  if (!isSupportedProviderId(target)) {
    io.writeError(
      formatErrorMessage(
        `Unsupported provider "${arg}". Herbie is free-only and supports only "${GROQ_PROVIDER_ID}" or "${OLLAMA_PROVIDER_ID}".`,
        theme,
      ),
    );
    return;
  }

  if (target === GROQ_PROVIDER_ID) {
    if (!providers.groq) {
      io.writeError(
        formatErrorMessage(
          "GROQ_API_KEY is not set. Add GROQ_API_KEY to .env and retry /provider groq.",
          theme,
        ),
      );
      return;
    }

    const targetModel = getLastModel(GROQ_PROVIDER_ID);
    const outcome = session.switchModel({ provider: GROQ_PROVIDER_ID, id: targetModel });
    io.writeLine(
      formatSuccessMessage(`Switched provider to ${GROQ_PROVIDER_ID} (${targetModel}).`, theme),
    );
    if (outcome.sanitizedMetadata) {
      io.writeLine(
        formatInfoMessage(
          "Stripped incompatible provider metadata from earlier conversation turns.",
          theme,
        ),
      );
    }
    return;
  }

  let targetModel = getLastModel(OLLAMA_PROVIDER_ID).trim();
  if (targetModel.length === 0) {
    try {
      const models = await providers.ollama.listModels(
        signal !== undefined ? { signal } : undefined,
      );
      const firstModel = models[0];
      if (firstModel !== undefined) {
        targetModel = firstModel.id;
        setLastModel(OLLAMA_PROVIDER_ID, targetModel);
      } else {
        io.writeLine(
          formatWarningMessage(
            'No local Ollama models found. Run "ollama pull <model>" and select one with /model <name>.',
            theme,
          ),
        );
      }
    } catch (error: unknown) {
      if (signal?.aborted) {
        throw error;
      }
      io.writeError(formatErrorMessage(formatCliError(error, secrets), theme));
      io.writeLine(
        formatInfoMessage(
          'Start Ollama ("ollama serve"), pull a local model, and run /model <name>.',
          theme,
        ),
      );
    }
  }

  const outcome = session.switchModel({ provider: OLLAMA_PROVIDER_ID, id: targetModel });
  if (targetModel.length > 0) {
    io.writeLine(
      formatSuccessMessage(`Switched provider to ${OLLAMA_PROVIDER_ID} (${targetModel}).`, theme),
    );
  } else {
    io.writeLine(
      formatSuccessMessage(
        `Switched provider to ${OLLAMA_PROVIDER_ID} (no model selected; run /model <name>).`,
        theme,
      ),
    );
  }

  if (outcome.sanitizedMetadata) {
    io.writeLine(
      formatInfoMessage(
        "Stripped incompatible provider metadata from earlier conversation turns.",
        theme,
      ),
    );
  }
}

export async function handleSlashCommand(
  input: string,
  context: SlashCommandContext,
): Promise<SlashCommandResult> {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) {
    return { handled: false };
  }

  const commandToken = trimmed.split(/\s+/, 1)[0] ?? trimmed;
  const cmd = commandToken.toLowerCase();
  const arg = trimmed.slice(commandToken.length).trim();

  switch (cmd) {
    case "/help":
      context.io.writeLine(renderSlashHelpText(context.theme));
      return { handled: true, exit: false };

    case "/exit":
    case "/quit":
      context.io.writeLine(context.theme.muted("Goodbye."));
      return { handled: true, exit: true };

    case "/clear":
      context.session.clearHistory();
      context.io.writeLine(formatSuccessMessage("Conversation history cleared.", context.theme));
      return { handled: true, exit: false };

    case "/status": {
      const model = context.session.getModel();
      const rateLimit = context.session.getRateLimit();
      context.io.writeLine(
        renderStatusSummary(
          {
            provider: toSupportedProvider(model.provider),
            model: model.id,
            workspace: context.workspace,
            messageCount: context.session.getMessageCount(),
            groqConfigured: context.providers.groq !== undefined,
            ollamaBaseUrl: context.settings.ollamaBaseUrl,
            usage: context.session.getUsage(),
            ...(rateLimit !== undefined ? { rateLimit } : {}),
          },
          context.theme,
        ),
      );
      return { handled: true, exit: false };
    }

    case "/model":
      await handleModelCommand(arg, context);
      return { handled: true, exit: false };

    case "/provider":
      await handleProviderCommand(arg, context);
      return { handled: true, exit: false };

    default:
      context.io.writeLine(
        formatWarningMessage(
          `Unknown command "${cmd}". Type /help to see available commands.`,
          context.theme,
        ),
      );
      return { handled: true, exit: false };
  }
}
