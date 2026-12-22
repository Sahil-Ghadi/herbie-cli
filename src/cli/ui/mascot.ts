import {
  bgColorCode,
  type ColorLevel,
  fgColorCode,
  type RgbColor,
  type TerminalTheme,
} from "./theme.js";

/**
 * Detailed H.E.R.B.I.E. robot pixel art (16 columns x 14 pixel rows -> 7 terminal rows).
 * Uses Unicode half-block characters (▀, ▄, █) for square pixel rendering in color
 * terminals, with crisp monochrome Unicode (NO_COLOR) and pure 7-bit ASCII fallbacks.
 */
export const HERBIE_MASCOT_WIDTH = 16;
export const HERBIE_MASCOT_HEIGHT = 7;

type PixelKey = "." | "M" | "T" | "D" | "E" | "A";

const ROBOT_PALETTE: Readonly<Record<Exclude<PixelKey, ".">, RgbColor>> = {
  M: { r: 94, g: 234, b: 212, ansi256: 121, basicFg: 92, basicBg: 102 },
  T: { r: 20, g: 166, b: 150, ansi256: 36, basicFg: 32, basicBg: 42 },
  D: { r: 12, g: 35, b: 42, ansi256: 234, basicFg: 30, basicBg: 40 },
  E: { r: 220, g: 255, b: 249, ansi256: 195, basicFg: 97, basicBg: 107 },
  A: { r: 251, g: 191, b: 36, ansi256: 221, basicFg: 93, basicBg: 103 },
};

// A two-leaf antenna, mint shell, inset face and two little feet.
export const HERBIE_ROBOT_PIXELS: readonly string[] = [
  ".........AAA....",
  "....MMM.AAA.....",
  ".....MMMM.......",
  ".......T........",
  "...MMMMMMMMMM...",
  "..MMMMMMMMMMMM..",
  ".MMMDDDDDDDDMMM.",
  ".MMDDEEDDEEDDMM.",
  "TMMDDEEDDEEDDMMT",
  "TMMDDEEDDEEDDMMT",
  ".TMMDDDDDDDDMMT.",
  "..TMMMMMMMMMMT..",
  "...TTTTTTTTTT...",
  "....TT....TT....",
];

export const HERBIE_MASCOT_UNICODE_MONO: readonly string[] = [
  "    ▄▄▄ ▄▀▀▀    ",
  "      ▀█▀       ",
  "  ▄██████████▄  ",
  " ██▀ ▄▄  ▄▄ ▀██ ",
  "███  ██  ██  ███",
  " ▀██▄▄▄▄▄▄▄▄██▀ ",
  "   ▀██▀▀▀▀██▀   ",
];

export const HERBIE_MASCOT_ASCII: readonly string[] = [
  "    __   __     ",
  "      \\ /       ",
  "   +--------+   ",
  "  /          \\  ",
  " [|  ()  ()  |] ",
  "  '----------'  ",
  "    ~~    ~~    ",
];

const ANSI_RESET = "\x1b[0m";

function renderHalfBlockPair(top: PixelKey, bottom: PixelKey, level: ColorLevel): string {
  if (top === "." && bottom === ".") {
    return " ";
  }

  if (top !== "." && bottom === ".") {
    return `${fgColorCode(ROBOT_PALETTE[top], level)}▀${ANSI_RESET}`;
  }

  if (top === "." && bottom !== ".") {
    return `${fgColorCode(ROBOT_PALETTE[bottom], level)}▄${ANSI_RESET}`;
  }

  if (top === bottom && top !== ".") {
    return `${fgColorCode(ROBOT_PALETTE[top], level)}█${ANSI_RESET}`;
  }

  const topColor = ROBOT_PALETTE[top as Exclude<PixelKey, ".">];
  const bottomColor = ROBOT_PALETTE[bottom as Exclude<PixelKey, ".">];
  return `${fgColorCode(topColor, level)}${bgColorCode(bottomColor, level)}▀${ANSI_RESET}`;
}

function renderColoredPixelMascot(level: ColorLevel, blink: boolean): readonly string[] {
  const lines: string[] = [];

  for (let row = 0; row < HERBIE_ROBOT_PIXELS.length; row += 2) {
    const topRow = HERBIE_ROBOT_PIXELS[row] ?? ".".repeat(HERBIE_MASCOT_WIDTH);
    const bottomRow = HERBIE_ROBOT_PIXELS[row + 1] ?? ".".repeat(HERBIE_MASCOT_WIDTH);
    let line = "";

    for (let col = 0; col < HERBIE_MASCOT_WIDTH; col += 1) {
      const top = (topRow[col] ?? ".") as PixelKey;
      const bottom = (bottomRow[col] ?? ".") as PixelKey;
      // Keep the bottom pixel of each eye lit during a blink.
      line += renderHalfBlockPair(
        blink && top === "E" ? "D" : top,
        blink && bottom === "E" && top !== "E" ? "D" : bottom,
        level,
      );
    }

    lines.push(line);
  }

  return lines;
}

export function getRawMascotLines(unicode: boolean): readonly string[] {
  return unicode ? HERBIE_MASCOT_UNICODE_MONO : HERBIE_MASCOT_ASCII;
}

export function renderMascotLines(theme: TerminalTheme, blink = false): readonly string[] {
  const { unicode, colorLevel } = theme.capabilities;

  if (!unicode) {
    return HERBIE_MASCOT_ASCII.map((line, index) =>
      index === 0 ? theme.warning(line) : theme.accent(line),
    );
  }

  if (colorLevel === "none") {
    return HERBIE_MASCOT_UNICODE_MONO;
  }

  return renderColoredPixelMascot(colorLevel, blink);
}
