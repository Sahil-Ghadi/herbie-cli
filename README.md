# herbie-cli

An open-source, model-agnostic CLI coding agent built from scratch in TypeScript.

## Goals

- **Lightweight and fast**: Minimal dependencies, zero third-party agent frameworks.
- **Model-agnostic**: Clean separation between the core agent runtime and LLM providers.
- **UI-independent core**: The agent runtime stays decoupled from the terminal layer (Node.js Readline initially, Ink in Phase 5).
- **Cross-platform**: First-class support for Windows, Linux, and macOS.

## Prerequisites

- [Node.js](https://nodejs.org/) `>= 20.0.0`
- [pnpm](https://pnpm.io/)

## Getting Started

```bash
# Install dependencies
pnpm install

# Copy environment template (never commit .env)
cp .env.example .env

# Run the CLI in development mode
pnpm dev

# Build to dist/
pnpm build

# Run type-checking, linting, and tests
pnpm typecheck
pnpm lint
pnpm test
```

## Project Structure

```text
herbie-cli/
├── src/
│   ├── index.ts        # Public library entry point
│   ├── cli/            # Terminal interface (decoupled from core)
│   ├── core/           # Core agent runtime & context management
│   ├── providers/      # LLM provider abstractions & adapters
│   └── tools/          # Tool definitions & execution engine
├── tests/              # Vitest unit and integration tests
├── AGENTS.md           # Engineering rules & contributor guidelines
└── ROADMAP.md          # Phased development roadmap
```

## Documentation

- [ROADMAP.md](./ROADMAP.md) — Sequenced development plan and progress tracker.
- [AGENTS.md](./AGENTS.md) — Architecture boundaries, development rules, and workflow conventions.

## License

MIT
