# Roadmap

This roadmap tracks sequential development of **herbie-cli**, an open-source, model-agnostic CLI coding agent built from scratch in TypeScript.

Each phase must be completed before moving to the next. Core runtime components remain decoupled from the terminal interface across all phases.

---

## Phase 1 — Basic CLI and agent runtime

- [x] **1.1 Project initialization**: Strict TypeScript setup, pnpm tooling, directory boundaries, Git configuration, Vitest infrastructure, linter/formatter, and initial documentation.
- [x] **1.2 Core message architecture**: Provider-agnostic, immutable conversation and content-block types (`src/core/messages.ts`) with structured tool arguments, tool results, provider metadata, and separated system prompt context.
- [x] **1.3 Universal provider abstraction**: Provider contracts (`src/providers/types.ts`), structured provider errors (`src/providers/errors.ts`), and provider registry (`src/providers/registry.ts`).
- [x] **1.4 First LLM integration**: Protocol-adapter provider architecture (`adapters/chat-completions.ts`, `adapters/ollama-native.ts`, `shared/http.ts`, `models.ts`) with thin Groq (free-tier cloud) and Ollama (local) entries — automated tests and live Groq/Ollama text + tool-call verification complete.
- [x] **1.5 Interactive terminal input**: Original Herbie terminal visual identity (mascot, compact welcome banner, mint-green theme, `NO_COLOR`/ASCII/narrow-width support), Node.js Readline REPL, slash commands (`/help`, `/model`, `/provider`, `/clear`, `/status`, `/exit`), single-prompt mode, and secure `.env` configuration.
- [x] **1.6 Streaming responses**: Provider-independent `AsyncIterable<ProviderStreamEvent>` streaming contract, shared UTF-8 SSE/NDJSON parsers (`src/providers/shared/streams.ts`), Groq SSE and native Ollama NDJSON streaming, progressive terminal rendering with spinner handoff, and mid-stream `Ctrl+C` cancellation with consistent history rollback.
- [x] **1.7 Tool registry**: Extensible `ToolRegistry` with Zod runtime validation and provider JSON Schema projection (`src/tools/registry.ts`), fail-closed permission layer (`src/tools/permissions.ts`), bounded/cancellable `executeToolCall` engine (`src/tools/executor.ts`), lifecycle events, and harmless demo tools (`echo`, `calculator`, `get_current_time`).
- [x] **1.8 Agentic loop**: UI-independent autonomous agent runtime (`src/core/{agent,agent-loop,context,events,errors}.ts`) connecting streaming/non-streaming providers and the fail-closed tool engine with bounded iterations/tool-call limits, repeated-call guards, transactional history commit, and compact CLI tool indicators.
- [x] **1.9 Cancellation and error handling**: End-to-end `AbortSignal` propagation across CLI/agent/providers/streams/tools, concurrent-run protection, recoverable vs. terminal error normalization, failed-run token accounting, credential redaction, and streaming terminal escape-sequence sanitization.
- [x] **1.10 Complete runtime testing**: End-to-end integration tests, architecture and security audit, duplicate tool-call and oversized stream guards, reproducible performance benchmarks, release-readiness checks, and Phase 1 documentation (`docs/ARCHITECTURE.md`, `docs/PHASE1_REPORT.md`).

## Phase 2 — Coding capabilities

- [ ] **2.1 Read, write, and edit tools**: Safe filesystem reading, creation, and targeted editing.
- [ ] **2.2 Shell execution**: Cross-platform command execution with timeouts and output capture.
- [ ] **2.3 Workspace restrictions and permissions**: Path boundary enforcement and user confirmation for sensitive/destructive operations.
- [ ] **2.4 Codebase search**: Fast file discovery and text/pattern search across workspaces.
- [ ] **2.5 Automatic test execution**: Running project test suites and feeding failures back into the agent loop.

## Phase 3 — Multi-model architecture

- [ ] **3.1 Multiple providers**: Support additional LLM providers behind the unified provider interface.
- [ ] **3.2 Model switching and fallback**: Runtime model selection and graceful fallback handling.
- [ ] **3.3 Token and cost tracking**: Usage accounting per turn and per session.

## Phase 4 — Advanced agent features

- [ ] **4.1 Persistent sessions**: Save, list, and resume conversations across CLI invocations.
- [ ] **4.2 Context compaction**: Summarize or prune conversation history to stay within context windows.
- [ ] **4.3 Git checkpoints**: Snapshot and restore workspace state safely using Git.
- [ ] **4.4 Project instructions**: Discover and load repository-level instruction files (e.g., `AGENTS.md`).
- [ ] **4.5 MCP support**: Connect external tools and resources via the Model Context Protocol.

## Phase 5 — Production and open-source release

- [ ] **5.1 Terminal UI**: Rich terminal interface built with Ink, wired cleanly to the UI-agnostic core runtime.
- [ ] **5.2 Extension SDK**: Public TypeScript interfaces for custom tools, providers, and plugins.
- [ ] **5.3 Sandboxing**: Isolation options for untrusted tool and command execution.
- [ ] **5.4 Testing and benchmarking**: Comprehensive integration tests and coding-agent evaluation benchmarks.
- [ ] **5.5 Documentation and distribution**: End-user docs, contributor guides, CI/CD, GitHub releases, and npm publishing.
