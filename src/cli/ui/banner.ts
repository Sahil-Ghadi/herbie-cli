import { homedir } from "node:os";
import { APP_VERSION } from "../../index.js";
import { HERBIE_MASCOT_WIDTH, renderMascotLines } from "./mascot.js";
import { colorizeFg, type RgbColor, type TerminalTheme } from "./theme.js";

export const HERBIE_WORDMARK = "HERBIE";
export const HERBIE_TAGLINE = "Built for developers. Free by design.";

// Half blocks give the lowercase letters rounded corners and a square pixel grid.
const letters = [
  ["██    ", "██▄▄▄ ", "██▀▀██", "██  ██", "██  ██"],
  ["      ", "▄████▄", "██▄▄██", "██▀▀▀▀", "▀████▀"],
  ["     ", "██▄██", "██▀  ", "██   ", "██   "],
  ["██     ", "██▄▄▄▄ ", "██▀▀▀██", "██   ██", "██████▀"],
  [" ▄▄", "   ", " ██", " ██", " ██"],
  ["      ", "▄████▄", "██▄▄██", "██▀▀▀▀", "▀████▀"],
] as const;

function wordmarkRow(row: number): string {
  return letters.map((letter) => letter[row]).join(" ");
}

export const HERBIE_WORDMARK_UNICODE = [0, 1, 2, 3, 4].map(wordmarkRow);
export const HERBIE_WORDMARK_WIDTH = wordmarkRow(0).length;
export const HERBIE_WORDMARK_ASCII = [
  "##                  ##       ##       ",
  "## ###  ####  ## ## ## ###       #### ",
  "###  # ##__## ###   ###  ##  ## ##__##",
  "##  ## ##     ##    ##   ##  ## ##    ",
  "##  ##  ####  ##    ######   ##  #### ",
];

const ice: RgbColor = { r: 224, g: 255, b: 251, ansi256: 195, basicFg: 97, basicBg: 107 };

export interface WelcomeBannerInput {
  readonly version?: string;
  readonly provider: string;
  readonly model: string;
  readonly workspace: string;
  readonly theme: TerminalTheme;
}

export function renderWordmarkLines(
  theme: TerminalTheme,
  activeLetter: number = letters.length,
): readonly string[] {
  const { unicode, colorLevel } = theme.capabilities;
  if (!unicode) return HERBIE_WORDMARK_ASCII.map(theme.accentBold);

  return HERBIE_WORDMARK_UNICODE.map((_, row) =>
    letters
      .map((letter, index) => {
        const pixels = letter[row] ?? "";
        if (index > activeLetter) return " ".repeat(pixels.length);
        if (index === activeLetter) return colorizeFg(pixels, ice, colorLevel);
        if (index === 4 && row === 0) return theme.warning(pixels);
        return row === 4 ? theme.accentSoft(pixels) : theme.accent(pixels);
      })
      .join(" "),
  );
}

const padding = "  ";
const gap = "   ";

function heroRows(face: readonly string[], logo: readonly string[]) {
  const offset = Math.floor((face.length - logo.length) / 2);
  return [
    "",
    ...face.map((line, row) => {
      const text = logo[row - offset];
      return padding + line + (text ? gap + text : "");
    }),
  ];
}

// Rewind the full mascot before each frame. Readline takes over after the intro.
export async function playWordmarkIntro(
  theme: TerminalTheme,
  write: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const { isTTY, columns, colorLevel, unicode } = theme.capabilities;
  if (!isTTY || columns < 60 || colorLevel === "none" || !unicode) return;

  const mascot = renderMascotLines(theme);
  const blink = renderMascotLines(theme, true);
  for (let index = 0; index < letters.length && !signal?.aborted; index++) {
    const face = index === 2 || index === 3 ? blink : mascot;
    const logo = renderWordmarkLines(theme, index);
    const rows = heroRows(face, logo);
    write(rows.join("\n"));
    await new Promise((resolve) => setTimeout(resolve, 55));
    write(`\r\x1b[${rows.length - 1}A`);
  }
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
    input.provider.length + modelDisplay.length + workspaceDisplay.length + 8 <= maxLineWidth
      ? [
          `${theme.accent(input.provider)} ${theme.dim(sep)} ${theme.bold(modelDisplay)}  ${theme.dim(sep)}  ${theme.dim(workspaceDisplay)}`,
        ]
      : [
          `${theme.accent(input.provider)} ${theme.dim(sep)} ${theme.bold(modelDisplay)}`,
          theme.dim(workspaceDisplay),
        ];

  const hints =
    maxLineWidth >= 85
      ? `${theme.accent("/help")} ${theme.dim("commands")}  ${theme.dim(sep)}  ${theme.accent("/model")} ${theme.dim("models")}  ${theme.dim(sep)}  ${theme.accent("/provider")} ${theme.dim("switch")}  ${theme.dim(sep)}  ${theme.accent("/status")} ${theme.dim("info")}  ${theme.dim(sep)}  ${theme.accent("/exit")} ${theme.dim("quit")}`
      : maxLineWidth >= 44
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

  const inset = columns >= 30 ? padding : "";
  const width = columns - inset.length;
  const footer = formatFooterLines(input, modelLabel, width).map((line) => inset + line);
  const versionLabel = `v${version} ${sep} `;
  if (columns >= 60) {
    const budget = width - HERBIE_MASCOT_WIDTH - gap.length - versionLabel.length;
    const caption = theme.muted(versionLabel + truncateText(HERBIE_TAGLINE, budget, unicode));
    const indent = inset + " ".repeat(HERBIE_MASCOT_WIDTH) + gap;
    return [...heroRows(mascot, wordmark), indent + caption, "", ...footer].join("\n");
  }

  const title =
    columns >= 42
      ? ["", ...wordmark, theme.muted(truncateText(versionLabel + HERBIE_TAGLINE, width, unicode))]
      : [
          `${theme.accentBold(HERBIE_WORDMARK)} ${theme.muted(`v${version}`)}`,
          theme.muted(truncateText(HERBIE_TAGLINE, width, unicode)),
        ];
  const stacked = [...mascot, ...title].map((line) => (line ? inset + line : ""));
  return ["", ...stacked, "", ...footer].join("\n");
}
