/**
 * Development-only manual verification script for Phase 1.4 provider integrations.
 *
 * This script is intentionally separate from the production CLI (`src/cli/`) and
 * does NOT execute tools or implement an agent loop.
 *
 * Examples (PowerShell):
 *   pnpm exec tsx scripts/verify-providers.ts --provider groq --mode text
 *   pnpm exec tsx scripts/verify-providers.ts --provider groq --mode tools
 *   pnpm exec tsx scripts/verify-providers.ts --provider ollama --list-models
 *   pnpm exec tsx scripts/verify-providers.ts --provider ollama --mode text
 *   pnpm exec tsx scripts/verify-providers.ts --provider ollama --mode tools
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ConversationContext } from "../src/core/messages.js";
import { ProviderError } from "../src/providers/errors.js";
import { GROQ_FREE_TIER_MODELS, GroqProvider } from "../src/providers/groq.js";
import { OLLAMA_DEFAULT_BASE_URL, OllamaProvider } from "../src/providers/ollama.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import type { ProviderRequest, ToolDefinition } from "../src/providers/types.js";

function loadDotEnvIfPresent(envPath: string): void {
  if (!existsSync(envPath)) {
    return;
  }

  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

interface ParsedArgs {
  readonly provider: "groq" | "ollama";
  readonly mode: "text" | "tools";
  readonly model?: string;
  readonly listModels: boolean;
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  let providerRaw = process.env.HERBIE_PROVIDER?.trim().toLowerCase() || "groq";
  let modeRaw = "text";
  let model: string | undefined;
  let listModels = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--provider" && argv[i + 1]) {
      providerRaw = argv[i + 1]?.trim().toLowerCase() ?? providerRaw;
      i += 1;
    } else if (arg === "--mode" && argv[i + 1]) {
      modeRaw = argv[i + 1]?.trim().toLowerCase() ?? modeRaw;
      i += 1;
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[i + 1]?.trim();
      i += 1;
    } else if (arg === "--list-models") {
      listModels = true;
    }
  }

  if (providerRaw !== "groq" && providerRaw !== "ollama") {
    throw new Error(`Unsupported --provider "${providerRaw}". Expected "groq" or "ollama".`);
  }

  if (modeRaw !== "text" && modeRaw !== "tools") {
    throw new Error(`Unsupported --mode "${modeRaw}". Expected "text" or "tools".`);
  }

  return {
    provider: providerRaw,
    mode: modeRaw,
    listModels,
    ...(model ? { model } : {}),
  };
}

const SAMPLE_READ_ONLY_TOOLS: readonly ToolDefinition[] = [
  {
    name: "get_file_summary",
    description: "Return a short summary of a file in the repository.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path to the file, e.g. package.json",
        },
      },
      required: ["path"],
    },
  },
];

function buildVerificationContext(mode: "text" | "tools"): ConversationContext {
  if (mode === "tools") {
    return {
      systemPrompt:
        "You are a coding assistant. When asked to inspect a file, invoke the get_file_summary tool instead of guessing.",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Please inspect package.json using the get_file_summary tool.",
            },
          ],
        },
      ],
    };
  }

  return {
    systemPrompt: "You are Herbie, a concise coding assistant.",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Reply with a single short sentence confirming you are ready to help with TypeScript.",
          },
        ],
      },
    ],
  };
}

async function main(): Promise<void> {
  loadDotEnvIfPresent(resolve(process.cwd(), ".env"));
  const args = parseCliArgs(process.argv.slice(2));
  const registry = new ProviderRegistry();

  if (args.provider === "groq") {
    if (args.listModels) {
      process.stdout.write("Verified Groq free-tier models:\n");
      for (const model of GROQ_FREE_TIER_MODELS) {
        process.stdout.write(`- ${model.id} (${model.name})\n`);
      }
      return;
    }

    const apiKey = process.env.GROQ_API_KEY ?? "";
    const groq = new GroqProvider({ apiKey });
    registry.register(groq);

    const modelId = args.model ?? process.env.GROQ_MODEL?.trim() ?? "";
    if (!modelId) {
      throw new Error(
        'Missing Groq model ID. Set GROQ_MODEL in .env or pass --model (e.g., --model "openai/gpt-oss-120b").',
      );
    }

    const request: ProviderRequest = {
      model: { provider: "groq", id: modelId },
      context: buildVerificationContext(args.mode),
      ...(args.mode === "tools" ? { tools: SAMPLE_READ_ONLY_TOOLS } : {}),
      options: { temperature: 0, maxTokens: 256 },
    };

    const response = await registry.get("groq").generate(request);
    process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
    return;
  }

  const baseUrl = process.env.OLLAMA_BASE_URL?.trim() || OLLAMA_DEFAULT_BASE_URL;
  const ollama = new OllamaProvider({ baseUrl });
  registry.register(ollama);

  if (args.listModels) {
    const models = await ollama.listModels();
    process.stdout.write(`Installed local Ollama models at ${ollama.baseUrl}:\n`);
    if (models.length === 0) {
      process.stdout.write('- (none installed; pull a local model with "ollama pull <model>")\n');
    } else {
      for (const model of models) {
        process.stdout.write(`- ${model.id}\n`);
      }
    }
    return;
  }

  const modelId = args.model ?? process.env.OLLAMA_MODEL?.trim() ?? "";
  if (!modelId) {
    throw new Error(
      "Missing Ollama model ID. Set OLLAMA_MODEL in .env or pass --model (run with --list-models to see installed local models).",
    );
  }

  const request: ProviderRequest = {
    model: { provider: "ollama", id: modelId },
    context: buildVerificationContext(args.mode),
    ...(args.mode === "tools" ? { tools: SAMPLE_READ_ONLY_TOOLS } : {}),
    options: { temperature: 0, maxTokens: 256 },
  };

  const response = await registry.get("ollama").generate(request);
  process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
}

main().catch((error: unknown) => {
  if (error instanceof ProviderError) {
    process.stderr.write(
      `ProviderError [${error.details.provider}/${error.details.code}]: ${error.message}\n`,
    );
  } else if (error instanceof Error) {
    process.stderr.write(`Error: ${error.message}\n`);
  } else {
    process.stderr.write(`Error: ${String(error)}\n`);
  }
  process.exitCode = 1;
});
