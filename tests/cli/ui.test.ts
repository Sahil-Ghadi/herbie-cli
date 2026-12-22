import { describe, expect, it, vi } from "vitest";
import {
  formatWorkspacePath,
  HERBIE_TAGLINE,
  HERBIE_WORDMARK,
  HERBIE_WORDMARK_ASCII,
  HERBIE_WORDMARK_UNICODE,
  HERBIE_WORDMARK_WIDTH,
  playWordmarkIntro,
  renderWelcomeBanner,
  renderWordmarkLines,
} from "../../src/cli/ui/banner.js";
import {
  getRawMascotLines,
  HERBIE_MASCOT_ASCII,
  HERBIE_MASCOT_HEIGHT,
  HERBIE_MASCOT_UNICODE_MONO,
  HERBIE_MASCOT_WIDTH,
  HERBIE_ROBOT_PIXELS,
  renderMascotLines,
} from "../../src/cli/ui/mascot.js";
import {
  createAgentEventRenderer,
  createLoadingIndicator,
  createStreamTextRenderer,
  extractVisibleAssistantText,
  formatAssistantResponse,
  formatCliError,
  formatErrorMessage,
  formatPrompt,
  formatSuccessMessage,
  formatWarningMessage,
  renderHelpText,
  renderStatusSummary,
  sanitizeTerminalText,
  type TerminalIO,
} from "../../src/cli/ui/renderer.js";
import {
  createTheme,
  detectTerminalCapabilities,
  stripAnsi,
  visibleLength,
} from "../../src/cli/ui/theme.js";
import { AgentError } from "../../src/core/errors.js";
import type { AssistantMessage } from "../../src/core/messages.js";
import { ProviderError } from "../../src/providers/errors.js";
import { OLLAMA_DEFAULT_BASE_URL } from "../../src/providers/ollama.js";
import { ToolError } from "../../src/tools/errors.js";

describe("terminal capabilities and theme", () => {
  it("respects NO_COLOR and disables ANSI codes even on interactive TTYs", () => {
    const caps = detectTerminalCapabilities({
      env: { NO_COLOR: "1", COLORTERM: "truecolor", WT_SESSION: "wt-1" },
      isTTY: true,
      columns: 100,
      platform: "win32",
    });

    expect(caps.colorLevel).toBe("none");
    expect(caps.unicode).toBe(true);

    const theme = createTheme(caps);
    const styled = theme.accentBold("HERBIE");
    expect(styled).toBe("HERBIE");
    expect(styled).not.toContain("\x1b[");
  });

  it("disables colors on non-TTY streams and disables colors + Unicode on TERM=dumb", () => {
    const nonTty = detectTerminalCapabilities({
      env: { COLORTERM: "truecolor" },
      isTTY: false,
      columns: 80,
      platform: "linux",
    });
    expect(nonTty.colorLevel).toBe("none");

    const dumb = detectTerminalCapabilities({
      env: { TERM: "dumb", FORCE_COLOR: "1" },
      isTTY: true,
      columns: 80,
      platform: "linux",
    });
    expect(dumb.colorLevel).toBe("none");
    expect(dumb.unicode).toBe(false);
  });

  it("enables mint-green truecolor in Windows Terminal and falls back cleanly on limited terminals", () => {
    const wt = detectTerminalCapabilities({
      env: { WT_SESSION: "abc" },
      isTTY: true,
      columns: 100,
      platform: "win32",
    });
    expect(wt.colorLevel).toBe("truecolor");
    expect(wt.unicode).toBe(true);

    const wtTheme = createTheme(wt);
    expect(wtTheme.accent("Herbie")).toContain("\x1b[38;2;94;234;212m");
    expect(stripAnsi(wtTheme.accentBold("HERBIE"))).toBe("HERBIE");
    expect(stripAnsi(formatPrompt(wtTheme))).toBe("❯ ");

    const legacyWin = detectTerminalCapabilities({
      env: {},
      isTTY: true,
      columns: 80,
      platform: "win32",
    });
    expect(legacyWin.colorLevel).toBe("basic");
    expect(legacyWin.unicode).toBe(false);

    const legacyTheme = createTheme(legacyWin);
    expect(legacyTheme.accent("Herbie")).toContain("\x1b[92m");
    expect(stripAnsi(formatPrompt(legacyTheme))).toBe("> ");
  });
});

describe("Herbie robot mascot module", () => {
  it("provides detailed 16x14 H.E.R.B.I.E. pixel art, monochrome Unicode, and pure 7-bit ASCII silhouettes", () => {
    expect(HERBIE_ROBOT_PIXELS).toHaveLength(HERBIE_MASCOT_HEIGHT * 2);
    for (const pixelRow of HERBIE_ROBOT_PIXELS) {
      expect(pixelRow.length).toBe(HERBIE_MASCOT_WIDTH);
    }

    expect(HERBIE_MASCOT_UNICODE_MONO).toHaveLength(HERBIE_MASCOT_HEIGHT);
    expect(HERBIE_MASCOT_ASCII).toHaveLength(HERBIE_MASCOT_HEIGHT);

    for (const line of getRawMascotLines(true)) {
      expect(line.length).toBe(HERBIE_MASCOT_WIDTH);
    }
    for (const line of getRawMascotLines(false)) {
      expect(line.length).toBe(HERBIE_MASCOT_WIDTH);
      // Pure 7-bit ASCII check
      expect(/^[\x20-\x7e]+$/.test(line)).toBe(true);
    }

    // Truecolor Unicode mode renders coloured half-block pixel art.
    const colorTheme = createTheme({
      isTTY: true,
      columns: 90,
      colorLevel: "truecolor",
      unicode: true,
    });
    const renderedColor = renderMascotLines(colorTheme);
    expect(renderedColor).toHaveLength(HERBIE_MASCOT_HEIGHT);
    expect(renderedColor.join("")).toContain("\x1b[38;2;");
    expect(renderedColor.join("")).toContain("\x1b[48;2;");
    for (const line of renderedColor) {
      expect(visibleLength(line)).toBe(HERBIE_MASCOT_WIDTH);
    }

    // NO_COLOR Unicode mode uses monochrome silhouette with zero ANSI escape sequences.
    const monoUnicodeTheme = createTheme({
      isTTY: true,
      columns: 90,
      colorLevel: "none",
      unicode: true,
    });
    expect(renderMascotLines(monoUnicodeTheme)).toEqual(HERBIE_MASCOT_UNICODE_MONO);

    // ASCII fallback mode with NO_COLOR uses pure 7-bit ASCII.
    const asciiTheme = createTheme({
      isTTY: false,
      columns: 90,
      colorLevel: "none",
      unicode: false,
    });
    expect(renderMascotLines(asciiTheme)).toEqual(HERBIE_MASCOT_ASCII);
  });
});

describe("welcome banner and narrow terminal adaptation", () => {
  it("reveals six letters in place and leaves the cursor at the banner origin", async () => {
    vi.useFakeTimers();
    try {
      const theme = createTheme({
        isTTY: true,
        columns: 80,
        colorLevel: "truecolor",
        unicode: true,
      });
      const chunks: string[] = [];
      const intro = playWordmarkIntro(theme, (chunk) => chunks.push(chunk));
      await vi.runAllTimersAsync();
      await intro;
      expect(chunks).toHaveLength(12);
      const eyeRow = (frame: number) => chunks[frame * 2]?.split("\n")[5]?.split("   ")[0];
      expect(eyeRow(2)).not.toBe(eyeRow(0));
      expect(eyeRow(2)).toBe(`  ${renderMascotLines(theme, true)[4]}`);
      expect(eyeRow(5)).toBe(eyeRow(0));
      const banner = renderWelcomeBanner({
        theme,
        provider: "groq",
        model: "test",
        workspace: "~/dev",
      });
      const lines = stripAnsi(banner).split("\n");
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
      for (let i = 0; i < chunks.length; i += 2) {
        expect(chunks[i + 1]).toBe("\r\x1b[7A");
        const rows = stripAnsi(chunks[i] ?? "").split("\n");
        expect(rows).toHaveLength(HERBIE_MASCOT_HEIGHT + 1);
        expect(rows[0]).toBe("");
        for (const row of rows.slice(2, 7))
          expect(row.length).toBe(2 + HERBIE_MASCOT_WIDTH + 3 + HERBIE_WORDMARK_WIDTH);
      }
      expect(
        stripAnsi(chunks[0] ?? "")
          .split("\n")[3]
          ?.trimEnd(),
      ).toMatch(/██▄▄▄$/);
      expect(
        stripAnsi(chunks[10] ?? "")
          .split("\n")
          .slice(0, 7),
      ).toEqual(lines.slice(0, 7));
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips motion on redirected, monochrome, ASCII and stacked displays", async () => {
    const write = vi.fn();
    for (const override of [
      { isTTY: false },
      { colorLevel: "none" as const },
      { unicode: false },
      { columns: 59 },
    ]) {
      await playWordmarkIntro(
        createTheme({
          isTTY: true,
          columns: 80,
          colorLevel: "truecolor",
          unicode: true,
          ...override,
        }),
        write,
      );
    }
    expect(write).not.toHaveBeenCalled();
  });

  it("renders side-by-side H.E.R.B.I.E. robot and mint-green HERBIE block lettering with version, tagline, and footer", () => {
    const theme = createTheme({
      isTTY: true,
      columns: 90,
      colorLevel: "truecolor",
      unicode: true,
    });

    const wordmarkLines = renderWordmarkLines(theme);
    expect(wordmarkLines).toHaveLength(5);
    for (const line of wordmarkLines) {
      expect(visibleLength(line)).toBe(HERBIE_WORDMARK_WIDTH);
    }
    expect(wordmarkLines.map(stripAnsi)).toEqual(HERBIE_WORDMARK_UNICODE);

    const banner = renderWelcomeBanner({
      version: "0.1.0",
      provider: "groq",
      model: "openai/gpt-oss-120b",
      workspace: "C:\\Users\\dev\\projects\\herbie-cli",
      theme,
    });
    const plain = stripAnsi(banner);
    const lines = plain.split("\n");

    expect(lines[0]).toBe("");
    expect(lines[1]?.startsWith("  ")).toBe(true);
    for (let i = 0; i < 5; i += 1) {
      expect(lines[i + 2]).toContain(HERBIE_WORDMARK_UNICODE[i]);
      expect((lines[i + 2] ?? "").length).toBe(2 + HERBIE_MASCOT_WIDTH + 3 + HERBIE_WORDMARK_WIDTH);
    }

    expect(lines[7]?.trimEnd()).toBe(`  ${stripAnsi(renderMascotLines(theme)[6] ?? "").trimEnd()}`);
    expect(lines[8]).toBe(`${" ".repeat(2 + HERBIE_MASCOT_WIDTH + 3)}v0.1.0 · ${HERBIE_TAGLINE}`);

    // Metadata & hints sit below the entire banner.
    const footer = lines.slice(10).join("\n");
    expect(footer).toContain("groq");
    expect(footer).toContain("openai/gpt-oss-120b");
    expect(footer).toContain("herbie-cli");
    expect(footer).toContain("/help");
    expect(footer).toContain("/model");
    expect(footer).toContain("/provider");
    expect(footer).toContain("/exit");
  });

  it("adapts cleanly across standard (64), medium-narrow (48), and ultra-narrow (30) widths in pure ASCII + NO_COLOR", () => {
    const longWorkspace = "C:\\Users\\developer\\Documents\\Repositories\\open-source\\herbie-cli";

    for (const width of [87, 86, 64, 60, 59, 48, 44, 42, 30]) {
      const theme = createTheme({
        isTTY: false,
        columns: width,
        colorLevel: "none",
        unicode: false,
      });

      const banner = renderWelcomeBanner({
        version: "0.1.0",
        provider: "groq",
        model: "openai/gpt-oss-120b",
        workspace: longWorkspace,
        theme,
      });

      expect(banner).not.toContain("\x1b[");
      expect(banner).toContain("v0.1.0");
      expect(banner).toContain("groq");
      expect(banner).toContain("+--------+");

      if (width >= 42) {
        expect(banner).toContain(HERBIE_WORDMARK_ASCII[0]);
      } else {
        expect(banner).toContain(HERBIE_WORDMARK);
      }

      for (const line of banner.split("\n")) {
        expect(visibleLength(line)).toBeLessThanOrEqual(width);
        expect(/^[\x20-\x7e]*$/.test(line)).toBe(true);
      }
    }
  });

  it("shortens workspace paths using home tilde and middle ellipsis", () => {
    expect(formatWorkspacePath("/home/alice/projects/herbie", 40, "/home/alice")).toBe(
      "~/projects/herbie",
    );
    const truncated = formatWorkspacePath(
      "C:\\Users\\alice\\deeply\\nested\\workspace\\herbie-cli",
      28,
      "C:\\Users\\alice",
    );
    expect(truncated.startsWith("~")).toBe(true);
    expect(truncated).toContain("...");
    expect(truncated.length).toBeLessThanOrEqual(28);
  });
});

describe("renderer, assistant filtering, loading indicator, and status formatting", () => {
  it("hides raw reasoning (ThinkingContent) and provider metadata from assistant output", () => {
    const theme = createTheme({
      isTTY: false,
      columns: 80,
      colorLevel: "none",
      unicode: false,
    });

    const message: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "thinking",
          text: "Secret internal chain of thought",
          metadata: { provider: "groq", data: { signature: "opaque_sig" } },
        },
        { type: "text", text: "Clean developer-facing answer." },
      ],
      metadata: {
        provider: "groq",
        data: { responseId: "chatcmpl_internal_999" },
      },
    };

    expect(extractVisibleAssistantText(message)).toBe("Clean developer-facing answer.");
    const rendered = formatAssistantResponse(message, theme, false);
    expect(rendered).toBe("Clean developer-facing answer.");
    expect(rendered).not.toContain("Secret internal");
    expect(rendered).not.toContain("opaque_sig");
    expect(rendered).not.toContain("chatcmpl_internal_999");
  });

  it("renders status summary with session usage and Groq quota headers or local Ollama notice", () => {
    const theme = createTheme({
      isTTY: false,
      columns: 80,
      colorLevel: "none",
      unicode: false,
    });

    const groqStatus = renderStatusSummary(
      {
        provider: "groq",
        model: "openai/gpt-oss-120b",
        workspace: "/work/herbie-cli",
        messageCount: 4,
        groqConfigured: true,
        ollamaBaseUrl: OLLAMA_DEFAULT_BASE_URL,
        usage: { inputTokens: 150, outputTokens: 42, cachedInputTokens: 16 },
        rateLimit: {
          limitRequests: "1000",
          remainingRequests: "998",
          resetRequests: "1m",
          limitTokens: "8000",
          remainingTokens: "7808",
        },
      },
      theme,
    );
    expect(groqStatus).toContain("GROQ_API_KEY");
    expect(groqStatus).toContain("configured");
    expect(groqStatus).toContain("input 150");
    expect(groqStatus).toContain("998/1000 req");
    expect(groqStatus).toContain("7808/8000 tok");

    const ollamaStatus = renderStatusSummary(
      {
        provider: "ollama",
        model: "qwen3:8b",
        workspace: "/work/herbie-cli",
        messageCount: 0,
        groqConfigured: false,
        ollamaBaseUrl: OLLAMA_DEFAULT_BASE_URL,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      },
      theme,
    );
    expect(ollamaStatus).toContain("Local inference (no cloud API quota)");
  });

  it("animates loading indicator only on TTYs with color enabled and stays silent on non-TTY", () => {
    vi.useFakeTimers();
    try {
      const ttyChunks: string[] = [];
      const ttyIO: TerminalIO = {
        write: (text) => ttyChunks.push(text),
        writeLine: () => {},
        writeError: () => {},
      };
      const ttyTheme = createTheme({
        isTTY: true,
        columns: 80,
        colorLevel: "truecolor",
        unicode: true,
      });

      const ttyLoader = createLoadingIndicator(ttyIO, ttyTheme, 50);
      ttyLoader.start("Thinking");
      vi.advanceTimersByTime(110);
      ttyLoader.stop();

      expect(ttyChunks.length).toBeGreaterThanOrEqual(3);
      expect(ttyChunks.join("")).toContain("Thinking");
      expect(ttyChunks[ttyChunks.length - 1]).toBe("\r\x1b[2K");

      const nonTtyChunks: string[] = [];
      const nonTtyIO: TerminalIO = {
        write: (text) => nonTtyChunks.push(text),
        writeLine: () => {},
        writeError: () => {},
      };
      const nonTtyTheme = createTheme({
        isTTY: false,
        columns: 80,
        colorLevel: "none",
        unicode: false,
      });

      const nonTtyLoader = createLoadingIndicator(nonTtyIO, nonTtyTheme, 50);
      nonTtyLoader.start("Thinking");
      vi.advanceTimersByTime(150);
      nonTtyLoader.stop();
      expect(nonTtyChunks).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("formats status notices, help text, and redacted ProviderErrors without stack traces", () => {
    const theme = createTheme({
      isTTY: false,
      columns: 80,
      colorLevel: "none",
      unicode: false,
    });

    expect(formatSuccessMessage("Done", theme)).toBe("[ok] Done");
    expect(formatWarningMessage("Heads up", theme)).toBe("[warn] Heads up");
    expect(formatErrorMessage("Failed", theme)).toBe("[error] Failed");

    const help = renderHelpText(theme);
    for (const token of [
      "--provider",
      "--model",
      "--prompt",
      "--version",
      "/help",
      "/status",
      "/exit",
    ]) {
      expect(help).toContain(token);
    }

    const secret = "gsk_superSecretKeyNeverShow1234";
    const formatted = formatCliError(
      new ProviderError(`Auth failed for ${secret}`, {
        provider: "groq",
        code: "authentication",
        retryable: false,
        statusCode: 401,
      }),
      [secret],
    );
    expect(formatted).not.toContain(secret);
    expect(formatted).toContain("[REDACTED]");
    expect(formatted).toContain("GROQ_API_KEY");
    expect(formatted).not.toContain("at ");

    const rateLimit = formatCliError(
      new ProviderError("Rate limit hit", {
        provider: "groq",
        code: "rate_limit",
        retryable: true,
        retryAfterMs: 4200,
      }),
    );
    expect(rateLimit).toContain("5s");
    expect(rateLimit).toContain("/provider ollama");
  });

  it("streams progressive text, stops spinner on first text delta, hides reasoning/tool deltas, and prevents duplicate printing", () => {
    const writes: string[] = [];
    const io: TerminalIO = {
      write: (text) => writes.push(text),
      writeLine: (line = "") => writes.push(`${line}\n`),
      writeError: () => {},
    };
    const theme = createTheme({
      isTTY: false,
      columns: 80,
      colorLevel: "none",
      unicode: false,
    });

    let stopCount = 0;
    const fakeLoader = {
      start: () => {},
      stop: () => {
        stopCount += 1;
      },
    };

    const renderer = createStreamTextRenderer(io, theme, {
      interactive: true,
      loader: fakeLoader,
    });

    // Thinking and tool deltas must not stop spinner or print output.
    renderer.handleEvent({ type: "thinking_delta", delta: "hidden thought" });
    renderer.handleEvent({
      type: "tool_call_delta",
      index: 0,
      id: "call_1",
      name: "read_file",
      argumentsDelta: '{"path":"a.ts"}',
    });
    expect(writes).toEqual([]);
    expect(stopCount).toBe(0);

    // First visible text delta stops spinner and writes progressively.
    renderer.handleEvent({ type: "text_delta", delta: "Hello " });
    expect(stopCount).toBe(1);
    renderer.handleEvent({ type: "text_delta", delta: "Herbie!" });

    // Done event must NOT duplicate the already-streamed text.
    renderer.handleEvent({
      type: "done",
      response: {
        model: { provider: "groq", id: "openai/gpt-oss-120b" },
        finishReason: "stop",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", text: "hidden thought" },
            { type: "text", text: "Hello Herbie!" },
          ],
        },
      },
    });
    renderer.finish();

    const output = writes.join("");
    expect(output).toBe("\nHello Herbie!\n\n");
    expect(output).not.toContain("hidden thought");
    expect(output).not.toContain("read_file");
  });

  it("renders compact agent tool indicators and AgentErrors without exposing arguments or raw reasoning", () => {
    const writes: string[] = [];
    const io: TerminalIO = {
      write: (text) => writes.push(text),
      writeLine: (line = "") => writes.push(`${line}\n`),
      writeError: () => {},
    };
    const theme = createTheme({
      isTTY: false,
      columns: 80,
      colorLevel: "none",
      unicode: true,
    });

    const renderer = createAgentEventRenderer(io, theme, { interactive: true });
    renderer.handleEvent({
      type: "run_start",
      model: { provider: "groq", id: "openai/gpt-oss-120b" },
    });
    renderer.handleEvent({ type: "turn_start", iteration: 1 });
    renderer.handleEvent({ type: "thinking_delta", delta: "hidden internal reasoning" });
    renderer.handleEvent({
      type: "tool_call_delta",
      index: 0,
      id: "c1",
      name: "calculator",
      argumentsDelta: '{"secret_arg":"never_print"}',
    });
    renderer.handleEvent({
      type: "tool_start",
      toolCallId: "c1",
      toolName: "calculator",
      arguments: { operation: "multiply", a: 125, b: 48 },
    });
    renderer.handleEvent({
      type: "tool_complete",
      result: {
        toolCallId: "c1",
        toolName: "calculator",
        content: [{ type: "text", text: "6000" }],
        isError: false,
        durationMs: 2,
        truncated: false,
      },
    });
    renderer.handleEvent({ type: "turn_start", iteration: 2 });
    renderer.handleEvent({ type: "text_delta", delta: "125 × 48 = 6000" });
    renderer.handleEvent({
      type: "assistant_message",
      streamed: true,
      message: { role: "assistant", content: [{ type: "text", text: "125 × 48 = 6000" }] },
    });
    renderer.handleEvent({
      type: "run_end",
      result: {
        context: { systemPrompt: "", messages: [] },
        finalMessage: { role: "assistant", content: [{ type: "text", text: "125 × 48 = 6000" }] },
        stopReason: "completed",
        iterations: 2,
        totalToolCalls: 1,
        usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
      },
    });

    const output = writes.join("");
    expect(output).toContain("Calling calculator…");
    expect(output).toContain("✓ calculator completed");
    expect(output).toContain("125 × 48 = 6000");
    expect(output).not.toContain("hidden internal reasoning");
    expect(output).not.toContain("never_print");

    expect(formatCliError(new AgentError("Too many steps", { code: "max_iterations" }))).toContain(
      "/clear",
    );
    expect(
      formatCliError(new AgentError("Loop detected", { code: "repeated_tool_call" })),
    ).toContain("/clear");
  });

  it("sanitizes malicious ANSI/OSC/control sequences across split streaming chunks and formats quota/tool/concurrent errors cleanly", () => {
    // CSI clear screen, color spoof, OSC 52 clipboard hijack, OSC 8 hyperlink, 8-bit CSI, BEL, BS, CR
    const hostile =
      "\x1b[2J\x1b[31mFAKE\x1b[0m\x1b]52;c;YWJj\x07\x1b]8;;https://evil.test\x1b\\Click\x1b]8;;\x1b\\\x9b2K\x07\x08Safe\r\nLine\t2";
    expect(sanitizeTerminalText(hostile)).toBe("FAKEClickSafe\nLine\t2");

    // Split escape sequences across text_delta chunks in createAgentEventRenderer
    const writes: string[] = [];
    const io: TerminalIO = {
      write: (text) => writes.push(text),
      writeLine: (line = "") => writes.push(`${line}\n`),
      writeError: () => {},
    };
    const theme = createTheme({
      isTTY: false,
      columns: 80,
      colorLevel: "none",
      unicode: false,
    });

    const renderer = createAgentEventRenderer(io, theme, { interactive: false });
    renderer.handleEvent({ type: "turn_start", iteration: 1 });
    renderer.handleEvent({ type: "text_delta", delta: "Hello \x1b" });
    renderer.handleEvent({ type: "text_delta", delta: "]52;c;ZXZpbA==" });
    renderer.handleEvent({ type: "text_delta", delta: "\x07World\x1b[" });
    renderer.handleEvent({ type: "text_delta", delta: "31m!" });
    renderer.finish();

    expect(writes.join("")).toBe("Hello World!\n");

    // Quota-exhausted 429 vs invalid response vs ToolError vs concurrent_run
    const quotaMsg = formatCliError(
      new ProviderError("Groq free-tier quota exhausted.", {
        provider: "groq",
        code: "rate_limit",
        retryable: false,
        statusCode: 429,
      }),
    );
    expect(quotaMsg).toContain("quota reset");
    expect(quotaMsg).toContain("/provider ollama");

    const invalidRespMsg = formatCliError(
      new ProviderError("Bad payload", {
        provider: "groq",
        code: "invalid_response",
        retryable: false,
      }),
    );
    expect(invalidRespMsg).toContain("/model");

    const toolDeniedMsg = formatCliError(
      new ToolError("Denied write", {
        code: "permission_denied",
        toolName: "write_file",
      }),
    );
    expect(toolDeniedMsg).toContain("permission policy");

    const concurrentMsg = formatCliError(
      new AgentError("Run already in progress.", {
        code: "concurrent_run",
        recoverable: true,
      }),
    );
    expect(concurrentMsg).toContain("already in progress");
  });
});
