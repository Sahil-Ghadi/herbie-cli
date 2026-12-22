export type ColorLevel = "none" | "basic" | "ansi256" | "truecolor";

export interface TerminalCapabilities {
  readonly isTTY: boolean;
  readonly columns: number;
  readonly colorLevel: ColorLevel;
  readonly unicode: boolean;
}

export interface DetectCapabilitiesOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly platform?: NodeJS.Platform;
}

export interface TerminalTheme {
  readonly capabilities: TerminalCapabilities;
  readonly symbols: {
    readonly prompt: string;
    readonly bullet: string;
    readonly separator: string;
    readonly activeMarker: string;
    readonly success: string;
    readonly warning: string;
    readonly error: string;
    readonly spinnerFrames: readonly string[];
  };
  accent(text: string): string;
  accentBold(text: string): string;
  accentSoft(text: string): string;
  muted(text: string): string;
  dim(text: string): string;
  bold(text: string): string;
  success(text: string): string;
  warning(text: string): string;
  error(text: string): string;
}

const ANSI_RESET = "\x1b[0m";
const ANSI_BOLD = "\x1b[1m";
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI CSI escape sequences require matching ESC (\x1b).
const ANSI_ESCAPE_PATTERN = /\x1b\[[0-9;]*m/g;

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly ansi256: number;
  readonly basicFg: number;
  readonly basicBg: number;
}

export function fgColorCode(color: RgbColor, level: ColorLevel): string {
  switch (level) {
    case "none":
      return "";
    case "truecolor":
      return `\x1b[38;2;${color.r};${color.g};${color.b}m`;
    case "ansi256":
      return `\x1b[38;5;${color.ansi256}m`;
    case "basic":
      return `\x1b[${color.basicFg}m`;
  }
}

export function bgColorCode(color: RgbColor, level: ColorLevel): string {
  switch (level) {
    case "none":
      return "";
    case "truecolor":
      return `\x1b[48;2;${color.r};${color.g};${color.b}m`;
    case "ansi256":
      return `\x1b[48;5;${color.ansi256}m`;
    case "basic":
      return `\x1b[${color.basicBg}m`;
  }
}

export function colorizeFg(text: string, color: RgbColor, level: ColorLevel, bold = false): string {
  if (level === "none" || text.length === 0) {
    return text;
  }
  return `${bold ? ANSI_BOLD : ""}${fgColorCode(color, level)}${text}${ANSI_RESET}`;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, "");
}

export function visibleLength(text: string): number {
  return stripAnsi(text).length;
}

function detectColorLevel(env: NodeJS.ProcessEnv, isTTY: boolean): ColorLevel {
  // Respect https://no-color.org strictly: any non-empty NO_COLOR disables color.
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return "none";
  }

  if (env.FORCE_COLOR === "0") {
    return "none";
  }

  const term = (env.TERM ?? "").toLowerCase();
  if (term === "dumb") {
    return "none";
  }

  const forceColor = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "";
  if (!isTTY && !forceColor) {
    return "none";
  }

  const colorTerm = (env.COLORTERM ?? "").toLowerCase();
  if (
    colorTerm.includes("truecolor") ||
    colorTerm.includes("24bit") ||
    env.WT_SESSION !== undefined ||
    env.TERM_PROGRAM === "iTerm.app" ||
    env.TERM_PROGRAM === "vscode"
  ) {
    return "truecolor";
  }

  if (term.includes("256color")) {
    return "ansi256";
  }

  return "basic";
}

function detectUnicodeSupport(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  isTTY: boolean,
): boolean {
  if (env.HERBIE_ASCII === "1") {
    return false;
  }

  const term = (env.TERM ?? "").toLowerCase();
  if (term === "dumb") {
    return false;
  }

  if (platform === "win32") {
    // Windows Terminal, VS Code integrated terminal, ConEmu/Cmder, and PowerShell 7+
    // render Unicode block & box characters cleanly; fall back to ASCII on legacy conhost.
    return Boolean(
      env.WT_SESSION ||
        env.TERM_PROGRAM === "vscode" ||
        env.ConEmuTask ||
        env.ANSICON ||
        env.TERM_PROGRAM === "mintty" ||
        (term.startsWith("xterm") && isTTY),
    );
  }

  const locale = `${env.LC_ALL ?? ""}:${env.LC_CTYPE ?? ""}:${env.LANG ?? ""}`.toLowerCase();
  if (locale.includes("utf-8") || locale.includes("utf8")) {
    return true;
  }

  // macOS and modern Linux terminals default to UTF-8 even when LANG is unset.
  return platform === "darwin" || isTTY;
}

export function detectTerminalCapabilities(
  options: DetectCapabilitiesOptions = {},
): TerminalCapabilities {
  const env = options.env ?? process.env;
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY);
  const rawColumns = options.columns ?? process.stdout.columns ?? 80;
  const columns = Number.isFinite(rawColumns) && rawColumns > 0 ? Math.floor(rawColumns) : 80;
  const platform = options.platform ?? process.platform;

  return {
    isTTY,
    columns,
    colorLevel: detectColorLevel(env, isTTY),
    unicode: detectUnicodeSupport(env, platform, isTTY),
  };
}

interface PaletteCodes {
  readonly accent: string;
  readonly accentSoft: string;
  readonly muted: string;
  readonly dim: string;
  readonly success: string;
  readonly warning: string;
  readonly error: string;
}

function getPaletteCodes(level: ColorLevel): PaletteCodes | undefined {
  switch (level) {
    case "none":
      return undefined;
    case "truecolor":
      // Mint green primary (#5EEAD4 / #2DD4BF), neutral slate grey (#94A3B8 / #64748B).
      return {
        accent: "\x1b[38;2;94;234;212m",
        accentSoft: "\x1b[38;2;45;212;191m",
        muted: "\x1b[38;2;148;163;184m",
        dim: "\x1b[38;2;100;116;139m",
        success: "\x1b[38;2;94;234;212m",
        warning: "\x1b[38;2;251;191;36m",
        error: "\x1b[38;2;248;113;113m",
      };
    case "ansi256":
      return {
        accent: "\x1b[38;5;121m",
        accentSoft: "\x1b[38;5;80m",
        muted: "\x1b[38;5;248m",
        dim: "\x1b[38;5;242m",
        success: "\x1b[38;5;121m",
        warning: "\x1b[38;5;221m",
        error: "\x1b[38;5;203m",
      };
    case "basic":
      return {
        accent: "\x1b[92m",
        accentSoft: "\x1b[32m",
        muted: "\x1b[90m",
        dim: "\x1b[90m",
        success: "\x1b[92m",
        warning: "\x1b[33m",
        error: "\x1b[31m",
      };
  }
}

export function createTheme(capabilities: TerminalCapabilities): TerminalTheme {
  const palette = getPaletteCodes(capabilities.colorLevel);

  const wrap = (code: string | undefined, text: string, bold = false): string => {
    if (!code || text.length === 0) {
      return text;
    }
    return `${bold ? ANSI_BOLD : ""}${code}${text}${ANSI_RESET}`;
  };

  const symbols = capabilities.unicode
    ? {
        prompt: "❯",
        bullet: "•",
        separator: "·",
        activeMarker: "●",
        success: "✓",
        warning: "▲",
        error: "✕",
        spinnerFrames: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const,
      }
    : {
        prompt: ">",
        bullet: "*",
        separator: "|",
        activeMarker: "*",
        success: "[ok]",
        warning: "[warn]",
        error: "[error]",
        spinnerFrames: ["-", "\\", "|", "/"] as const,
      };

  return {
    capabilities,
    symbols,
    accent: (text: string) => wrap(palette?.accent, text),
    accentBold: (text: string) => wrap(palette?.accent, text, true),
    accentSoft: (text: string) => wrap(palette?.accentSoft, text),
    muted: (text: string) => wrap(palette?.muted, text),
    dim: (text: string) => wrap(palette?.dim, text),
    bold: (text: string) =>
      palette !== undefined && text.length > 0 ? `${ANSI_BOLD}${text}${ANSI_RESET}` : text,
    success: (text: string) => wrap(palette?.success, text),
    warning: (text: string) => wrap(palette?.warning, text),
    error: (text: string) => wrap(palette?.error, text),
  };
}
