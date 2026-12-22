import { homedir } from "node:os";
import { APP_VERSION } from "../../index.js";
import { HERBIE_MASCOT_WIDTH, renderMascotLines } from "./mascot.js";
import { colorizeFg, type RgbColor, type TerminalTheme } from "./theme.js";

export const HERBIE_WORDMARK = "HERBIE";
export const HERBIE_TAGLINE = "Built for developers. Free by design.";

export const HERBIE_WORDMARK_WIDTH = 38;

/**
 * Large, bold 5-row Unicode block typography for HERBIE (38 columns wide).
 */
export const HERBIE_WORDMARK_UNICODE: readonly [string, string, string, string, string] = [
  "█   █  █████  ████▄  ████▄  ███  █████",
  "█   █  █      █   █  █   █   █   █    ",
  "█████  ████   ████▀  ████▄   █   ████ ",
  "█   █  █      █  █   █   █   █   █    ",
  "█   █  █████  █   █  ████▀  ███  █████",
];

/**
 * Pure 7-bit ASCII 5-row block typography fallback for HERBIE (38 columns wide).
 */
export const HERBIE_WORDMARK_ASCII: readonly [string, string, string, string, string] = [
  "#   #  #####  ####   ####   ###  #####",
  "#   #  #      #   #  #   #   #   #    ",
  "#####  ####   ####   ####    #   #### ",
  "#   #  #      #  #   #   #   #   #    ",
  "#   #  #####  #   #  ####   ###  #####",
];

// Subtle mint-green vertical gradient across the 5 rows of HERBIE block lettering.
const WORDMARK_MINT_GRADIENT: readonly [RgbColor, RgbColor, RgbColor, RgbColor, RgbColor] = [
  { r: 153, g: 246, b: 228, ansi256: 158, basicFg: 92, basicBg: 102 },
  { r: 118, g: 240, b: 220, ansi256: 122, basicFg: 92, basicBg: 102 },
  { r: 94, g: 234, b: 212, ansi256: 121, basicFg: 92, basicBg: 102 },
  { r: 64, g: 222, b: 200, ansi256: 85, basicFg: 32, basicBg: 42 },
  { r: 45, g: 212, b: 191, ansi256: 80, basicFg: 32, basicBg: 42 },
];

export interface WelcomeBannerInput {
  readonly version?: string;
  readonly provider: string;
  readonly model: string;
  readonly workspace: string;
  readonly theme: TerminalTheme;
}

export function renderWordmarkLines(theme: TerminalTheme): readonly string[] {
  const rawLines = theme.capabilities.unicode ? HERBIE_WORDMARK_UNICODE : HERBIE_WORDMARK_ASCII;
  const level = theme.capabilities.colorLevel;

  return rawLines.map((line, idx) => {
    const tone = WORDMARK_MINT_GRADIENT[idx] ?? WORDMARK_MINT_GRADIENT[2];
    return colorizeFg(line, tone, level, true);
  });
}

export function formatWorkspacePath(
  workspace: string,
  maxWidth: number,
  homeDir: string = homedir(),
): string {
  let display = workspace.trim();
  if (homeDir.length > 0 && display.startsWith(homeDir)) {
    const rest = display.slice(homeDir.length);
    if (rest.length === 0 || rest.startsWith("/") || rest.startsWith("\\")) {
      display = `~${rest}`;
    }
  }

  if (display.length <= maxWidth || maxWidth < 8) {
    return display;
  }

  const ellipsis = "...";
  const budget = maxWidth - ellipsis.length;
  const headLength = Math.max(2, Math.floor(budget * 0.35));
  const tailLength = Math.max(3, budget - headLength);
  return `${display.slice(0, headLength)}${ellipsis}${display.slice(display.length - tailLength)}`;
}

function truncateText(text: string, maxWidth: number, unicode: boolean): string {
  if (text.length <= maxWidth || maxWidth < 4) {
    return text;
  }
  const ellipsis = unicode ? "…" : "...";
  return `${text.slice(0, Math.max(1, maxWidth - ellipsis.length))}${ellipsis}`;
}

function formatFooterLines(
  input: WelcomeBannerInput,
  modelLabel: string,
  maxLineWidth: number,
): readonly string[] {
  const { theme } = input;
  const sep = theme.symbols.separator;
  const unicode = theme.capabilities.unicode;

  const modelBudget = Math.max(10, maxLineWidth - input.provider.length - 3);
  const modelDisplay = truncateText(modelLabel, modelBudget, unicode);
  const workspaceDisplay = formatWorkspacePath(input.workspace, maxLineWidth);

  const infoLines =
    maxLineWidth >= 68 &&
    input.provider.length + modelDisplay.length + workspaceDisplay.length + 6 <= maxLineWidth
      ? [
          `${theme.accent(input.provider)} ${theme.dim(sep)} ${theme.bold(modelDisplay)}  ${theme.dim(sep)}  ${theme.dim(workspaceDisplay)}`,
        ]
      : [
          `${theme.accent(input.provider)} ${theme.dim(sep)} ${theme.bold(modelDisplay)}`,
          theme.dim(workspaceDisplay),
        ];

  const hints =
    maxLineWidth >= 74
      ? `${theme.accent("/help")} ${theme.dim("commands")}  ${theme.dim(sep)}  ${theme.accent("/model")} ${theme.dim("models")}  ${theme.dim(sep)}  ${theme.accent("/provider")} ${theme.dim("switch")}  ${theme.dim(sep)}  ${theme.accent("/status")} ${theme.dim("info")}  ${theme.dim(sep)}  ${theme.accent("/exit")} ${theme.dim("quit")}`
      : maxLineWidth >= 42
        ? `${theme.accent("/help")} ${theme.dim(sep)} ${theme.accent("/model")} ${theme.dim(sep)} ${theme.accent("/provider")} ${theme.dim(sep)} ${theme.accent("/status")} ${theme.dim(sep)} ${theme.accent("/exit")}`
        : theme.dim("/help /model /provider /exit");

  return [...infoLines, hints];
}

export function renderWelcomeBanner(input: WelcomeBannerInput): string {
  const { theme } = input;
  const version = input.version ?? APP_VERSION;
  const columns = theme.capabilities.columns;
  const modelLabel = input.model.trim().length > 0 ? input.model : "(not selected)";
  const sep = theme.symbols.separator;
  const unicode = theme.capabilities.unicode;
  const mascot = renderMascotLines(theme);
  const wordmark = renderWordmarkLines(theme);

  // Wide & standard terminal (>= 60 columns):
  // Detailed H.E.R.B.I.E. robot on the left, large mint-green HERBIE block lettering
  // immediately to its right (vertically aligned across 7 rows), version + tagline
  // directly beneath the lettering, and provider/model/workspace/hints below the banner.
  if (columns >= 60) {
    const gap = "   ";
    const rightBudget = Math.max(HERBIE_WORDMARK_WIDTH, columns - HERBIE_MASCOT_WIDTH - gap.length);
    const versionPrefix = `v${version} ${sep} `;
    const taglineDisplay = truncateText(
      HERBIE_TAGLINE,
      Math.max(12, rightBudget - versionPrefix.length),
      unicode,
    );

    const heroLines = [
      `${mascot[0] ?? ""}${gap}${wordmark[0] ?? ""}`,
      `${mascot[1] ?? ""}${gap}${wordmark[1] ?? ""}`,
      `${mascot[2] ?? ""}${gap}${wordmark[2] ?? ""}`,
      `${mascot[3] ?? ""}${gap}${wordmark[3] ?? ""}`,
      `${mascot[4] ?? ""}${gap}${wordmark[4] ?? ""}`,
      `${mascot[5] ?? ""}`,
      `${mascot[6] ?? ""}${gap}${theme.muted(`v${version}`)} ${theme.dim(sep)} ${theme.muted(taglineDisplay)}`,
    ];

    const footerLines = formatFooterLines(input, modelLabel, columns);
    return [...heroLines, "", ...footerLines].join("\n");
  }

  // Medium-narrow terminal (42-59 columns):
  // Stacked H.E.R.B.I.E. robot + full 38-col HERBIE block lettering so neither wraps.
  if (columns >= 42) {
    const maxLineWidth = columns;
    const versionTagline = truncateText(
      `v${version} ${sep} ${HERBIE_TAGLINE}`,
      maxLineWidth,
      unicode,
    );
    const footerLines = formatFooterLines(input, modelLabel, maxLineWidth);

    return [...mascot, "", ...wordmark, theme.muted(versionTagline), "", ...footerLines].join("\n");
  }

  // Ultra-narrow terminal (< 42 columns): compact single-column stacked layout.
  const maxLineWidth = Math.max(16, columns);
  const footerLines = formatFooterLines(input, modelLabel, maxLineWidth);

  return [
    ...mascot,
    `${theme.accentBold(HERBIE_WORDMARK)} ${theme.muted(`v${version}`)}`,
    theme.muted(truncateText(HERBIE_TAGLINE, maxLineWidth, unicode)),
    "",
    ...footerLines,
  ].join("\n");
}
