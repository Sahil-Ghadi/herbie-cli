# herbie-cli

An open-source, model-agnostic CLI coding agent built from scratch in TypeScript.

> **Built for developers. Free by design.**

Herbie is currently **free-only**: you can run it without purchasing API credits or paid subscriptions by using Groq's free tier or local models via Ollama.

## Goals

- **Lightweight and fast**: Minimal dependencies, native Node.js `fetch`, zero third-party agent or provider SDK frameworks.
- **Model-agnostic**: Clean separation between the core message model, universal `LLMProvider` abstraction, and concrete provider adapters.
- **Free-first**: Verified free-tier cloud inference (Groq) and local inference (Ollama) with no silent paid upgrades or remote fallbacks.
- **UI-independent core**: Conversation state and providers stay decoupled from terminal rendering (Node.js Readline initially, Ink in Phase 5).
- **Cross-platform**: First-class support for Windows Terminal, PowerShell, Linux, and macOS (including `NO_COLOR`, narrow terminals, and ASCII fallbacks).

## Prerequisites

- [Node.js](https://nodejs.org/) `>= 20.0.0`
- [pnpm](https://pnpm.io/)

## Getting Started

```powershell
# Install dependencies
pnpm install

# Copy environment template (never commit .env)
Copy-Item .env.example .env

# Launch Herbie interactive CLI
pnpm dev

# Run a single non-interactive prompt
pnpm dev -- -p "Explain TypeScript discriminated unions in 2 sentences."

# Build to dist/ and run the compiled binary
pnpm build
node dist/cli/index.js --version
```

## Interactive CLI, Visual Identity & Real-Time Streaming (Phases 1.5–1.6)

Launching `pnpm dev` (or `node dist/cli/index.js`) opens Herbie's interactive Readline REPL featuring Herbie's compact robot mascot, mint-green visual theme, active provider/model/workspace header, and **real-time streaming text generation** (Groq SSE and native Ollama NDJSON). A lightweight spinner appears until the first visible token arrives, then clears automatically as tokens stream progressively.

### CLI Options

```text
herbie [options]

  --provider <id>     Select provider: groq or ollama (free-only)
  --model <id>        Select model ID for the active provider
  -p, --prompt <text> Run a single non-interactive prompt and exit
  --no-stream         Disable real-time streaming and wait for the full response
  -v, --version       Print version information and exit
  -h, --help          Show help and exit
```

### Slash Commands

| Command          | Description                                                                 |
| ---------------- | --------------------------------------------------------------------------- |
| `/help`          | Show available slash commands                                               |
| `/model [id]`    | List available free/local models or switch the active model                 |
| `/provider [id]` | Show or switch providers (`groq` or `ollama`)                               |
| `/clear`         | Clear in-memory conversation history                                        |
| `/status`        | Show active provider, model, workspace, session token usage, and quota info |
| `/exit`          | Exit Herbie gracefully (also supports `/quit` or `Ctrl+C` while idle)       |

### Terminal Compatibility

- **Colors**: Mint-green primary accent (`#5EEAD4`) with neutral grey secondary typography on truecolor/256-color/16-color TTYs. Automatically disables ANSI escape codes when `NO_COLOR` is set, `TERM=dumb`, or stdout is non-interactive.
- **Unicode & ASCII**: Automatically falls back to pure 7-bit ASCII mascot and symbols on limited consoles (or force ASCII with `HERBIE_ASCII=1`).
- **Narrow widths**: Compactly adapts the welcome layout for narrow (`< 58` cols) and ultra-narrow (`< 38` cols) terminal windows.
- **Privacy by default**: Raw model reasoning (`ThinkingContent`) and internal provider metadata are hidden by default and stripped cleanly when switching providers or models.

## Supported Providers

Herbie currently integrates two free-inference providers behind `LLMProvider`:

| Provider              | Inference Type  | API Endpoint                                                     | Credentials Required |
| --------------------- | --------------- | ---------------------------------------------------------------- | -------------------- |
| **Groq** (`groq`)     | Free-tier cloud | `https://api.groq.com/openai/v1/chat/completions`                | `GROQ_API_KEY`       |
| **Ollama** (`ollama`) | Local machine   | `http://localhost:11434` (`/api/chat`, `/api/tags`, `/api/show`) | None                 |

### Groq Setup (Free Tier)

1. Create a free account at [console.groq.com](https://console.groq.com) (no credit card required for the Free Plan).
2. Generate an API key at [console.groq.com/keys](https://console.groq.com/keys).
3. Copy `.env.example` to `.env` and set `GROQ_API_KEY` and `GROQ_MODEL`.

Curated free-tier coding and tool-calling models verified against Groq's documentation:

| Model ID              | Tool Calling | Vision | Reasoning | Documented Free-Tier Limits (Sample)             |
| --------------------- | ------------ | ------ | --------- | ------------------------------------------------ |
| `openai/gpt-oss-120b` | Yes          | No     | Yes       | 10–30 RPM, 100–1,000 RPD, 8,000 TPM, 200,000 TPD |
| `openai/gpt-oss-20b`  | Yes          | No     | Yes       | 30 RPM, 1,000 RPD, 8,000 TPM, 200,000 TPD        |
| `qwen/qwen3.8-27b`    | Yes          | Yes    | Yes       | 10–30 RPM, 100–1,000 RPD, 8,000 TPM, 200,000 TPD |

#### Free-Tier Limitations & Account Policy

- **Per-organization limits**: Groq free-tier RPM/RPD/TPM/TPD limits are shared across all API keys in your Groq organization and are subject to change. Check your live quotas at [console.groq.com/settings/limits](https://console.groq.com/settings/limits).
- **TPM prompt ceiling**: An 8,000 TPM free-tier ceiling means very large prompts can trigger `HTTP 413` or `HTTP 429`.
- **Allowlist enforcement**: Herbie restricts Groq requests to its verified free-tier catalog rather than assuming every model returned by `/models` is free.
- **Billing verification limitation**: Groq's API does not expose whether an organization has enabled paid Developer billing. Keeping your account on Groq's Free Plan is the user's responsibility; Herbie will never automatically switch to paid inference or purchase credits.
- **No automatic fallback yet**: Automatic fallback from Groq to Ollama is planned for Phase 3.

### Ollama Setup (Local Inference)

1. Install Ollama from [ollama.com](https://ollama.com/download) (Windows, macOS, or Linux).
2. Start the local Ollama service (`ollama serve`, or the desktop app).
3. Pull a local model manually (Herbie never downloads models automatically):

```powershell
ollama pull qwen3:8b
# or
ollama pull qwen2.5-coder:7b

ollama list
```

4. Set `OLLAMA_MODEL` in `.env` (for example, `OLLAMA_MODEL=qwen3:8b`).
5. **Local-only restriction**: Herbie enforces that `OLLAMA_BASE_URL` points to a local loopback address (`localhost`, `127.0.0.1`, or `::1`) and rejects Ollama `:cloud` / `-cloud` model tags.

## Environment Configuration

See [.env.example](./.env.example):

```env
HERBIE_PROVIDER=groq
GROQ_API_KEY=
GROQ_MODEL=openai/gpt-oss-120b
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=
```

Never commit `.env` or share API keys. All CLI and provider errors redact credentials and Bearer tokens before printing.

## Manual Launch & Verification (PowerShell)

```powershell
# Launch interactive Herbie REPL (uses .env defaults)
pnpm dev

# Launch directly with local Ollama
pnpm dev -- --provider ollama --model qwen3:8b

# Single non-interactive streaming prompt (clean progressive stdout)
pnpm dev -- -p "Summarize why strict TypeScript helps CLI tools."

# Single non-interactive non-streaming prompt (--no-stream)
pnpm dev -- --no-stream -p "Summarize why strict TypeScript helps CLI tools."

# Stream directly from local Ollama
pnpm dev -- --provider ollama --model qwen3:8b -p "Write a 3-line haiku about TypeScript."

# Test without colors or with ASCII mascot fallback
$env:NO_COLOR="1"; pnpm dev -- --help; Remove-Item Env:NO_COLOR
$env:HERBIE_ASCII="1"; pnpm dev; Remove-Item Env:HERBIE_ASCII

# Run development-only provider integration checks
pnpm exec tsx scripts/verify-providers.ts --provider groq --mode text
pnpm exec tsx scripts/verify-providers.ts --provider groq --mode tools
pnpm exec tsx scripts/verify-providers.ts --provider ollama --list-models
pnpm exec tsx scripts/verify-providers.ts --provider ollama --mode text --model qwen3:8b
pnpm exec tsx scripts/verify-providers.ts --provider ollama --mode tools --model qwen3:8b
```

## Troubleshooting

- **`GROQ_API_KEY is not set` or `HTTP 401/403`**: Add `GROQ_API_KEY` to `.env` or run `/provider ollama` for local inference.
- **`HTTP 413` on Groq**: Your prompt exceeds Groq's payload or free-tier TPM window (typically 8,000 TPM). Use `/clear` to reset history or switch to Ollama.
- **`HTTP 429` on Groq**: You hit a per-minute (`RPM`/`TPM`) or daily (`RPD`/`TPD`) free-tier limit. Check `/status` for remaining quota headers or switch to local Ollama with `/provider ollama`.
- **`Unable to connect to local Ollama service`**: Start Ollama locally (`ollama serve`) and confirm `OLLAMA_BASE_URL` points to `http://localhost:11434`.
- **`Ollama local model not found`**: Run `ollama list` to check installed models or `ollama pull <model>` to download one locally.

## Project Structure

```text
herbie-cli/
├── src/
│   ├── index.ts                # Public library entry point
│   ├── config/
│   │   └── settings.ts         # Secure .env loader, CLI flags & free-only provider setup
│   ├── cli/
│   │   ├── index.ts            # CLI entry point (--version, --help, -p, interactive REPL)
│   │   ├── session.ts          # In-memory conversation state & provider-switch sanitization
│   │   ├── repl.ts             # Node.js Readline REPL loop & Ctrl+C handling
│   │   ├── commands.ts         # Slash commands (/help, /model, /provider, /clear, /status, /exit)
│   │   └── ui/
│   │       ├── mascot.ts       # Dedicated reusable Herbie robot mascot (Unicode + ASCII)
│   │       ├── banner.ts       # Compact adaptive welcome screen
│   │       ├── theme.ts        # Mint-green palette, NO_COLOR & terminal capability detection
│   │       └── renderer.ts     # Prompt, loading indicator, status/help/error formatters
│   ├── core/                   # Core message architecture (UI-independent)
│   ├── providers/
│   │   ├── types.ts            # Universal provider & model contracts
│   │   ├── errors.ts           # Structured ProviderError hierarchy
│   │   ├── registry.ts         # ProviderRegistry
│   │   ├── models.ts           # Curated free-tier model catalogs
│   │   ├── shared/             # Native-fetch HTTP transport, SSE/NDJSON parsers & JSON helpers
│   │   ├── adapters/           # Protocol adapters (chat-completions, ollama-native)
│   │   ├── groq.ts             # Thin Groq provider entry
│   │   └── ollama.ts           # Thin local Ollama provider entry
│   └── tools/                  # Reserved for Phase 1.7 tool registry
├── scripts/                    # Development-only verification utilities (not packaged)
├── tests/                      # Vitest unit and integration tests (fully offline/mocked)
├── AGENTS.md                   # Engineering rules & contributor guidelines
└── ROADMAP.md                  # Phased development roadmap
```

## Documentation

- [ROADMAP.md](./ROADMAP.md) — Sequenced development plan and progress tracker.
- [AGENTS.md](./AGENTS.md) — Architecture boundaries, development rules, and workflow conventions.

## License

MIT
