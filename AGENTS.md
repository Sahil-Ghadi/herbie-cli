# AGENTS.md

Engineering rules, architectural boundaries, and contributor guidelines for **herbie-cli**.

---

## Project Overview

**herbie-cli** is an open-source, model-agnostic CLI coding agent built from scratch in TypeScript.

- **Goals**: Lightweight, fast, extensible, multi-provider, cross-platform (Windows, Linux, macOS), distributed via GitHub and npm.
- **Tech Stack**: TypeScript (`strict`), Node.js (`>=20`, ESM), pnpm, Zod, Vitest, Biome, Node.js Readline initially (Ink in Phase 5).
- **References**: [Pi](https://github.com/badlogic/pi-mono) and [Claude Code](https://code.claude.com/docs) for architectural inspiration only — never blindly copy implementations and always respect upstream licenses.

---

## Division of Responsibilities

### Project Author (Human) — Core Architecture & Runtime

The project author owns and implements:

- Core architecture design
- The agentic loop (`src/core/`)
- The provider abstraction (`src/providers/`)
- The tool execution engine (`src/tools/`)
- Context management and memory (`src/core/`)

### AI Engineering Assistant

The assistant supports with:

- Boilerplate and configuration files
- Debugging and code reviews
- Unit and integration tests (`tests/`)
- Terminal UI development (`src/cli/`)
- Documentation (`README.md`, `ROADMAP.md`, `AGENTS.md`)
- Architectural suggestions and trade-off analysis

> **Hard boundary**: Do not implement the author's core responsibilities without explicit instruction.

---

## Strict Development Rules

1. **Respect core ownership**: Do not implement the agentic loop, provider abstraction, tool execution engine, or context management without explicit instruction.
2. **No agent frameworks**: Do not introduce LangChain, CrewAI, Pi's agent runtime, or similar frameworks.
3. **Sequential roadmap**: Follow `ROADMAP.md` in order.
4. **No premature implementation**: Do not scaffold or build future phases ahead of schedule.
5. **Explain trade-offs**: Document and explain important engineering decisions and alternatives.
6. **Stay minimal**: Avoid unnecessary dependencies and overengineering.
7. **Protect secrets**: Never expose, log, or commit API keys or `.env` files.
8. **No destructive commands without approval**: Always ask before running destructive filesystem, Git, or system commands.
9. **Maintain living docs**: Keep `ROADMAP.md` and `AGENTS.md` updated as the project evolves.
10. **Decouple core from CLI**: Keep `src/core/`, `src/providers/`, and `src/tools/` strictly independent of `src/cli/` and terminal I/O so the runtime can be embedded, tested headlessly, or connected to Readline, Ink, or any other UI.

---

## Directory Structure

```text
src/
├── index.ts                # Public package entry point
├── config/
│   └── settings.ts         # Secure .env loader, CLI flag parser & free-only provider setup
├── cli/                    # Terminal interface (Readline initially, Ink in Phase 5)
│   ├── index.ts            # CLI entry point (--version, --help, -p single-prompt, REPL)
│   ├── session.ts          # In-memory CLI conversation state & provider-switch sanitization
│   ├── repl.ts             # Node.js Readline interactive REPL loop
│   ├── commands.ts         # Slash commands (/help, /model, /provider, /clear, /status, /exit)
│   └── ui/                 # Herbie visual identity (mascot, banner, theme, renderer)
├── core/                   # UI-agnostic autonomous agent runtime & context management
│   ├── messages.ts         # Immutable message, content block & ConversationContext types
│   ├── context.ts          # Immutable context transitions & provider-switch sanitization
│   ├── errors.ts           # Structured AgentError, recoverable classification & usage tracking
│   ├── events.ts           # AgentEvent union, AccumulatedTokenUsage & AgentRunResult
│   ├── agent-loop.ts       # Bounded multi-turn tool-calling loop (streaming & non-streaming)
│   └── agent.ts            # Stateful Agent with concurrent-run lock, transactional history & usage accounting
├── providers/              # Provider contracts, shared HTTP/streams, protocol adapters & thin entries
│   ├── shared/             # Reusable native-fetch HTTP transport, SSE/NDJSON parsers & JSON helpers
│   ├── adapters/           # Shared protocol implementations (chat-completions, ollama-native)
│   ├── models.ts           # Curated free-tier model catalogs
│   ├── groq.ts             # Groq free-tier provider entry
│   └── ollama.ts           # Local Ollama provider entry
└── tools/                  # UI-independent tool registry, fail-closed permissions, executor & built-ins
    ├── types.ts            # Strongly typed Tool<TInput>, defineTool & ToolExecutionResult contracts
    ├── errors.ts           # Structured ToolError & ToolErrorCode
    ├── events.ts           # Tool lifecycle events (tool_start, tool_permission_denied, tool_complete)
    ├── permissions.ts      # Fail-closed permission handler & harmless-demo allowlist
    ├── registry.ts         # ToolRegistry & Zod-to-JSON-Schema projection
    ├── executor.ts         # Bounded, cancellable tool execution engine & ToolResultMessage conversion
    ├── index.ts            # Public tool barrel exports & createBuiltinToolRegistry()
    └── builtin/            # Harmless Phase 1.7 demonstration tools (echo, calculator, time)
docs/                       # Architecture documentation & Phase 1 completion report
tests/                      # Vitest unit & end-to-end integration tests
```

---

## Coding Conventions

- **Pure ESM with `NodeNext`**: Use explicit `.js` extensions on relative TypeScript imports (e.g., `import { foo } from "./foo.js";`).
- **Strict TypeScript**: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and `verbatimModuleSyntax` are enabled. Use `import type` for type-only imports.
- **Cross-platform safety**: Use Node.js built-ins (`node:path`, `node:fs`, `node:url`) instead of OS-specific shell assumptions. Maintain LF line endings (`.gitattributes`).
- **Validation**: Use `zod` for runtime schema validation at system boundaries (CLI config, provider payloads, tool inputs).

---

## Development Commands

```bash
pnpm dev        # Run the CLI directly via tsx
pnpm build      # Compile TypeScript from src/ into dist/
pnpm typecheck  # Type-check src/ and tests/ without emitting files
pnpm test       # Run the Vitest test suite once
pnpm test:watch # Run Vitest in watch mode
pnpm lint       # Run Biome linting and formatting checks
pnpm format     # Format files in place with Biome
pnpm clean      # Remove dist/ (cross-platform)
```
