# Herbie CLI — Architecture

This document describes the architecture, module boundaries, security guarantees, and known limitations of **herbie-cli** at the completion of Phase 1 (Milestones 1.1–1.10).

---

## 1. Layered Architecture & Dependency Boundaries

Herbie is organized into five strict layers with **zero circular dependencies** and **zero core-to-CLI coupling**:

```text
src/cli/        -> Terminal UI, Readline REPL, slash commands, output sanitization
src/config/     -> Secure .env loader, CLI flag validation, free-only provider wiring
src/core/       -> UI-independent message model, context management, bounded agent loop, stateful Agent
src/providers/  -> Universal LLMProvider contract, shared HTTP/SSE/NDJSON transport, protocol adapters, thin provider entries
src/tools/      -> Typed ToolRegistry, Zod-to-JSON-Schema projection, fail-closed permissions, bounded executor, demo tools
```

### Hard Boundary Rules

- `src/core/`, `src/providers/`, and `src/tools/` **never** import from `src/cli/` or `src/config/`.
- `src/core/` **never** imports concrete providers (`groq.ts`, `ollama.ts`, `models.ts`, or `adapters/`). It interacts exclusively with `LLMProvider`, `ProviderRegistry`, `ProviderError`, and `ToolRegistry`.
- All data contracts (`ConversationContext`, `Message`, `AssistantContent`, `ToolResultMessage`) are immutable (`readonly`) and provider-agnostic.

---

## 2. Core Runtime (`src/core/`)

- **`messages.ts`**: Discriminated union of `UserMessage`, `AssistantMessage` (`text`, `thinking`, `tool_call`), and `ToolResultMessage` (explicitly carrying `toolCallId`, `toolName`, and `isError`). Tool call arguments distinguish `{ status: "parsed", value }` from `{ status: "invalid", raw, error }` so malformed model JSON never crashes parsing or executes blindly.
- **`context.ts`**: Pure immutable helpers (`createConversationContext`, `appendMessage`, `appendUserText`, `clearMessages`) and `sanitizeMessagesForModelSwitch()`, which strips incompatible provider metadata and thinking traces when switching providers or models.
- **`agent-loop.ts`**: Stateless `runAgentLoop()` executing the bounded cycle:
  1. Build `ProviderRequest` with registered `ToolDefinition[]` and `AbortSignal`.
  2. Consume `provider.stream()` (preferred when supported) or `provider.generate()`. Stops immediately on the first `done` event so duplicated completion frames cannot re-trigger execution.
  3. Never execute tool calls from `length`-truncated or `content_filter` responses, and strip unexecuted `tool_call` blocks from reusable history so no orphaned tool calls remain.
  4. Deduplicate `tool_call` IDs and execute tool calls sequentially through `executeToolCall()`.
  5. Convert every `ToolExecutionResult` (including recoverable unknown-tool, validation, permission-denied, and runtime errors) into a paired `ToolResultMessage` and continue until completion or a stopping guard (`DEFAULT_MAX_ITERATIONS = 8`, `DEFAULT_MAX_TOOL_CALLS = 16`, `DEFAULT_MAX_REPEATED_TOOL_CALLS = 3` using canonicalized JSON key ordering).
- **`agent.ts`**: Stateful `Agent` wrapper providing:
  - **Concurrent-run lock** (`isRunning()`): rejects overlapping `run()`, `switchModel()`, and `clearHistory()` with `AgentError("concurrent_run")`.
  - **Transactional conversation history**: commits `this.context` only on clean completion, preventing orphaned tool calls on mid-run failure or cancellation.
  - **Failed-run token accounting**: preserves and accumulates `usage` (including partial stream usage) even when a run fails or is cancelled.
- **`errors.ts`**: Structured `AgentError` with `isRecoverable` classification distinguishing recoverable failures (aborts, stream interruptions, loop limits, transient retryable provider errors) from terminal failures (authentication, quota exhaustion, unsupported features, invalid config, unknown errors).

---

## 3. Universal Provider Layer (`src/providers/`)

- **Universal contracts**: `LLMProvider` (`generate()` + optional `stream()`), `ProviderRegistry`, and normalized `ProviderError` (`authentication`, `rate_limit`, `network`, `timeout`, `invalid_request`, `model_not_found`, `context_length`, `unsupported_feature`, `server_error`, `invalid_response`, `aborted`, `unknown`).
- **Shared transport**:
  - `shared/http.ts`: Native Node.js `fetch` JSON and streaming transport with configurable timeouts, `AbortSignal` forwarding (including `dispose()` cleanup during body reads), DNS/socket/undici error classification, `Retry-After` parsing, and credential redaction.
  - `shared/streams.ts`: Fragmentation-safe UTF-8 SSE (`parseSseDataEvents`) and NDJSON (`parseNdjsonLines`) parsers with per-chunk timeouts, `AbortSignal` racing, reader cancellation/release, and bounded maximum event buffer size (`1 MiB` default) to prevent unbounded memory growth on malformed streams.
- **Protocol adapters & thin providers**:
  - `adapters/chat-completions.ts` + `groq.ts`: Groq free-tier cloud provider restricted to Herbie's verified free-tier catalog (`models.ts`), preserving rate-limit headers for `/status` and distinguishing daily quota exhaustion (`retryable: false`) from transient rate limits.
  - `adapters/ollama-native.ts` + `ollama.ts`: Local Ollama `/api/chat`, `/api/tags`, and `/api/show` integration restricted to loopback addresses (`localhost`, `127.0.0.1`, `::1`) and rejecting `:cloud` / `-cloud` model tags.

---

## 4. Tool Execution Engine (`src/tools/`)

- **`registry.ts`**: Strongly typed `Tool<TInput>` registration with duplicate-name rejection and Zod v4-to-JSON-Schema projection (`z.toJSONSchema()`).
- **`permissions.ts`**: Strict fail-closed `authorizeToolExecution()` — missing handlers, thrown errors, or malformed decisions always resolve to `{ allowed: false }`. Phase 1 CLI explicitly authorizes only the three harmless read-only demonstration tools (`echo`, `calculator`, `get_current_time`).
- **`executor.ts`**: Validates arguments with Zod, enforces permissions, re-checks `AbortSignal` after async authorization, enforces configurable timeouts and output truncation (`16,000` chars default), redacts secrets, and never throws (returns structured `ToolExecutionResult`).

---

## 5. Security Boundaries & Known Limitations

### Security Guarantees

- **Credential protection**: `.env` is gitignored and excluded from npm packaging. Explicit secrets, Bearer tokens, `gsk_*` keys, header API keys, URL basic auth, and query tokens are redacted across HTTP, agent, tool, and CLI error outputs.
- **Terminal injection protection**: Stateful `createTerminalTextSanitizer()` strips ANSI CSI, OSC (including OSC 52 clipboard / OSC 8 hyperlink), DCS/SOS/PM/APC, 8-bit C1 sequences, BEL, BS, CR overwrites, and NUL/DEL across arbitrarily split streaming chunks.
- **Free-only policy**: Only Groq free-tier catalog models and local loopback Ollama models are permitted. No silent paid fallbacks or automatic model downloads.

### Known Limitations (Phase 1)

- **Cooperative JavaScript cancellation**: `AbortSignal` cancels in-flight HTTP requests, active streams, and stops between tool calls, but cannot forcibly terminate arbitrary synchronous/non-cooperative JavaScript inside a custom tool's `execute()` function.
- **Groq billing verification**: Groq's API does not expose whether an organization has enabled paid billing; keeping the account on Groq's Free Plan remains the user's responsibility.
- **Demonstration tools only**: Filesystem read/write/edit, codebase search, and shell execution are deferred to Phase 2.
- **No automatic retries or provider fallback**: Transient errors and rate limits are surfaced clearly without retrying side-effecting operations or automatically switching providers (planned for Phase 3).
- **In-memory sessions only**: Conversation history resets on exit (persistent sessions and context compaction are planned for Phase 4).
