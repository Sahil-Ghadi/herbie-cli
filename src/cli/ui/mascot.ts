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

type PixelKey = "." | "W" | "S" | "G" | "B" | "D" | "M" | "A" | "C";

const ROBOT_PALETTE: Readonly<Record<Exclude<PixelKey, ".">, RgbColor>> = {
  // Cream-white metallic dome & torso highlight
  W: { r: 241, g: 245, b: 249, ansi256: 255, basicFg: 97, basicBg: 107 },
  // Cool silver chassis midtone
  S: { r: 196, g: 208, b: 222, ansi256: 251, basicFg: 37, basicBg: 47 },
  // Dark slate mechanical joints, ear-pods & hover thrusters
  G: { r: 100, g: 116, b: 139, ansi256: 244, basicFg: 90, basicBg: 100 },
  // Retro sky-cobalt mechanical trim (dome cap, collar & belt)
  B: { r: 56, g: 189, b: 248, ansi256: 75, basicFg: 96, basicBg: 106 },
  // Deep charcoal recessed optical visor
  D: { r: 15, g: 23, b: 42, ansi256: 234, basicFg: 30, basicBg: 40 },
  // Signature Herbie mint-green antenna beacon, primary sensor lens & core dial
  M: { r: 94, g: 234, b: 212, ansi256: 121, basicFg: 92, basicBg: 102 },
  // Warm amber secondary asymmetrical optical slit
  A: { r: 251, g: 191, b: 36, ansi256: 221, basicFg: 93, basicBg: 103 },
  // Pure specular glint inside the large left optical lens
  C: { r: 255, g: 255, b: 255, ansi256: 231, basicFg: 97, basicBg: 107 },
};

/**
 * 14x16 square-pixel grid for H.E.R.B.I.E.:
 * - Glowing mint antenna beacon & mechanical stalk
 * - Retro cobalt-blue dome cap & rounded cream-white cranium
 * - Side mechanical ear pods & dark recessed visor
 * - Asymmetrical eyes: large 2x2 mint camera lens with white specular glint (left)
 *   and smaller offset amber optical sensor slit (right)
 * - Mechanical collar, rounded torso with mint chest core, blue trim & twin hover pods
 */
export const HERBIE_ROBOT_PIXELS: readonly string[] = [
  ".......MM.......",
  ".......GG.......",
  "....BBBBBBBB....",
  "...BWWWWWWWWB...",
  "..SWDDDDDDDDWS..",
  ".GSWDCMDDDDDWGS.",
  ".GSWDMMDDDAADGS.",
  "..SWDDDDDDDDWS..",
  "...SSSSSSSSSS...",
  ".....GGBBGG.....",
  "...SSWWWWWWSS...",
  "..GSWWBMMBWWGS..",
  "...SSWBBBBWSS...",
  "....GG....GG....",
];

/**
 * Monochrome Unicode silhouette (7 rows x 16 cols) used when NO_COLOR is set
 * on Unicode-capable terminals so the asymmetrical eyes remain unmistakable.
 */
export const HERBIE_MASCOT_UNICODE_MONO: readonly string[] = [
  "       •        ",
  "   ▄▄██████▄▄   ",
  "  ██▀      ▀██  ",
  " ▐█▌ [◉]  ▪ ▐█▌ ",
  "  ▀██▄▄▄▄▄▄██▀  ",
  "   ▄█▀████▀█▄   ",
  "    ▀█▄  ▄█▀    ",
];

/**
 * Pure 7-bit ASCII fallback (7 rows x 16 cols) for legacy/limited terminals.
 */
export const HERBIE_MASCOT_ASCII: readonly string[] = [
  "       *        ",
  "   +--------+   ",
  "  /| .----. |\\  ",
  " =|| |O  -| ||= ",
  "  \\| '----' |/  ",
  "   +==[==]==+   ",
  "    [_]  [_]    ",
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

function renderColoredPixelMascot(level: ColorLevel): readonly string[] {
  const lines: string[] = [];

  for (let row = 0; row < HERBIE_ROBOT_PIXELS.length; row += 2) {
    const topRow = HERBIE_ROBOT_PIXELS[row] ?? ".".repeat(HERBIE_MASCOT_WIDTH);
    const bottomRow = HERBIE_ROBOT_PIXELS[row + 1] ?? ".".repeat(HERBIE_MASCOT_WIDTH);
    let line = "";

    for (let col = 0; col < HERBIE_MASCOT_WIDTH; col += 1) {
      const top = (topRow[col] ?? ".") as PixelKey;
      const bottom = (bottomRow[col] ?? ".") as PixelKey;
      line += renderHalfBlockPair(top, bottom, level);
    }

    lines.push(line);
  }

  return lines;
}

export function getRawMascotLines(unicode: boolean): readonly string[] {
  return unicode ? HERBIE_MASCOT_UNICODE_MONO : HERBIE_MASCOT_ASCII;
}

export function renderMascotLines(theme: TerminalTheme): readonly string[] {
  const { unicode, colorLevel } = theme.capabilities;

  if (!unicode) {
    if (colorLevel === "none") {
      return HERBIE_MASCOT_ASCII;
    }

    return [
      `       ${theme.accentBold("*")}        `,
      `   ${theme.accentSoft("+--------+")}   `,
      `  ${theme.muted("/|")} ${theme.dim(".----.")} ${theme.muted("|\\")}  `,
      ` ${theme.muted("=||")} ${theme.dim("|")}${theme.accentBold("O")}  ${theme.warning("-")}${theme.dim("|")} ${theme.muted("||=")} `,
      `  ${theme.muted("\\|")} ${theme.dim("'----'")} ${theme.muted("|/")}  `,
      `   ${theme.accentSoft("+==")}${theme.accent("[==]")}${theme.accentSoft("==+")}   `,
      `    ${theme.dim("[_]  [_]")}    `,
    ];
  }

  if (colorLevel === "none") {
    return HERBIE_MASCOT_UNICODE_MONO;
  }

  return renderColoredPixelMascot(colorLevel);
}
