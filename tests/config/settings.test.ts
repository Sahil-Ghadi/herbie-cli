import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createConfiguredProviders,
  DEFAULT_GROQ_MODEL,
  DEFAULT_SYSTEM_PROMPT,
  loadDotEnv,
  resolveCliSettings,
} from "../../src/config/settings.js";
import { OLLAMA_DEFAULT_BASE_URL } from "../../src/providers/ollama.js";

describe("loadDotEnv", () => {
  it("loads .env pairs safely without overriding existing environment variables", () => {
    const dir = mkdtempSync(join(tmpdir(), "herbie-env-"));
    const targetEnv: NodeJS.ProcessEnv = {
      EXISTING_KEY: "from-shell",
    };

    try {
      writeFileSync(
        join(dir, ".env"),
        [
          "# comment",
          "",
          "PLAIN_KEY=hello",
          "export EXPORTED_KEY=world",
          "SINGLE_QUOTED='keeps # hash'",
          'DOUBLE_QUOTED="line1\\nline2"',
          "INLINE_COMMENT=value # trailing comment",
          "EXISTING_KEY=from-dotenv",
          "malformed line",
        ].join("\n"),
        "utf8",
      );

      loadDotEnv(dir, targetEnv);

      expect(targetEnv.PLAIN_KEY).toBe("hello");
      expect(targetEnv.EXPORTED_KEY).toBe("world");
      expect(targetEnv.SINGLE_QUOTED).toBe("keeps # hash");
      expect(targetEnv.DOUBLE_QUOTED).toBe("line1\nline2");
      expect(targetEnv.INLINE_COMMENT).toBe("value");
      expect(targetEnv.EXISTING_KEY).toBe("from-shell");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is a no-op when .env does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "herbie-env-missing-"));
    try {
      const targetEnv: NodeJS.ProcessEnv = {};
      expect(() => loadDotEnv(dir, targetEnv)).not.toThrow();
      expect(targetEnv).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveCliSettings", () => {
  it("applies free-first defaults when no flags or env vars are set", () => {
    const settings = resolveCliSettings([], {});
    expect(settings.provider).toBe("groq");
    expect(settings.groqModel).toBe(DEFAULT_GROQ_MODEL);
    expect(settings.model).toBe(DEFAULT_GROQ_MODEL);
    expect(settings.ollamaBaseUrl).toBe(OLLAMA_DEFAULT_BASE_URL);
    expect(settings.ollamaModel).toBe("");
    expect(settings.groqApiKey).toBeUndefined();
    expect(settings.prompt).toBeUndefined();
    expect(settings.stream).toBe(true);
    expect(settings.showVersion).toBe(false);
    expect(settings.showHelp).toBe(false);
    expect(settings.systemPrompt).toBe(DEFAULT_SYSTEM_PROMPT);
  });

  it("reads provider, models, API key, and local Ollama URL from environment", () => {
    const settings = resolveCliSettings([], {
      HERBIE_PROVIDER: " OLLAMA ",
      GROQ_API_KEY: "  gsk_fake_key_123456  ",
      GROQ_MODEL: "openai/gpt-oss-20b",
      OLLAMA_MODEL: "qwen3:8b",
      OLLAMA_BASE_URL: "http://127.0.0.1:11435/",
    });

    expect(settings.provider).toBe("ollama");
    expect(settings.model).toBe("qwen3:8b");
    expect(settings.groqModel).toBe("openai/gpt-oss-20b");
    expect(settings.groqApiKey).toBe("gsk_fake_key_123456");
    expect(settings.ollamaBaseUrl).toBe("http://127.0.0.1:11435");
  });

  it("gives CLI flags precedence over environment variables", () => {
    const settings = resolveCliSettings(
      ["--provider=ollama", "--model", "qwen2.5-coder:7b", "--no-stream", "-p", "  Explain ESM  "],
      {
        HERBIE_PROVIDER: "groq",
        OLLAMA_MODEL: "llama3.2",
      },
    );

    expect(settings.provider).toBe("ollama");
    expect(settings.model).toBe("qwen2.5-coder:7b");
    expect(settings.ollamaModel).toBe("qwen2.5-coder:7b");
    expect(settings.stream).toBe(false);
    expect(settings.prompt).toBe("Explain ESM");
  });

  it("allows --version and --help even with invalid env settings", () => {
    const version = resolveCliSettings(["--version"], {
      HERBIE_PROVIDER: "openai",
      OLLAMA_BASE_URL: "https://remote.example.com",
    });
    expect(version.showVersion).toBe(true);

    const help = resolveCliSettings(["-h"], {
      HERBIE_PROVIDER: "anthropic",
      OLLAMA_BASE_URL: "https://remote.example.com",
    });
    expect(help.showHelp).toBe(true);
  });

  it("enforces free-only provider policy and local-only Ollama URLs", () => {
    expect(() => resolveCliSettings(["--provider", "openai"], {})).toThrow(/free-only/i);
    expect(() => resolveCliSettings([], { HERBIE_PROVIDER: "anthropic" })).toThrow(/free-only/i);
    expect(() => resolveCliSettings(["--provider=gemini"], {})).toThrow(/free-only/i);
    expect(() => resolveCliSettings([], { OLLAMA_BASE_URL: "https://ollama.com" })).toThrow(
      /local/i,
    );
  });

  it("rejects missing flag values, unknown flags, and unexpected positional arguments", () => {
    expect(() => resolveCliSettings(["--provider"], {})).toThrow(/missing value/i);
    expect(() => resolveCliSettings(["--provider="], {})).toThrow(/non-empty/i);
    expect(() => resolveCliSettings(["--model"], {})).toThrow(/missing value/i);
    expect(() => resolveCliSettings(["-p"], {})).toThrow(/missing value/i);
    expect(() => resolveCliSettings(["--unknown"], {})).toThrow(/unknown flag/i);
    expect(() => resolveCliSettings(["hello"], {})).toThrow(/unexpected argument/i);
  });
});

describe("createConfiguredProviders", () => {
  it("registers both Groq and Ollama when GROQ_API_KEY is present", () => {
    const settings = resolveCliSettings([], { GROQ_API_KEY: "gsk_fake_test_key_abc123" });
    const configured = createConfiguredProviders(settings);

    expect(configured.groq).toBeDefined();
    expect(configured.registry.has("groq")).toBe(true);
    expect(configured.registry.has("ollama")).toBe(true);
    expect(configured.warnings).toEqual([]);
  });

  it("omits Groq with a startup warning when Groq is active without GROQ_API_KEY", () => {
    const settings = resolveCliSettings([], {});
    const configured = createConfiguredProviders(settings);

    expect(configured.groq).toBeUndefined();
    expect(configured.registry.has("groq")).toBe(false);
    expect(configured.registry.has("ollama")).toBe(true);
    expect(configured.warnings).toHaveLength(1);
    expect(configured.warnings[0]).toContain("GROQ_API_KEY");
    expect(configured.warnings[0]).toContain("/provider ollama");
  });

  it("does not emit a Groq warning when starting directly with --provider ollama", () => {
    const settings = resolveCliSettings(["--provider", "ollama"], {});
    const configured = createConfiguredProviders(settings);

    expect(configured.groq).toBeUndefined();
    expect(configured.warnings).toEqual([]);
  });
});
