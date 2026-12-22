#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { formatVersionBanner } from "../index.js";

export interface CliOutput {
  writeLine: (line: string) => void;
}

const defaultOutput: CliOutput = {
  writeLine: (line: string) => {
    process.stdout.write(`${line}\n`);
  },
};

export function runCli(
  args: readonly string[] = process.argv.slice(2),
  output: CliOutput = defaultOutput,
): number {
  if (args.includes("--version") || args.includes("-v")) {
    output.writeLine(formatVersionBanner());
    return 0;
  }

  output.writeLine(
    `${formatVersionBanner()} — CLI initialized. Interactive mode coming in Phase 1.2.`,
  );
  return 0;
}

function isDirectExecution(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) {
    return false;
  }

  try {
    return pathToFileURL(realpathSync(entryPath)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const exitCode = runCli();
  process.exitCode = exitCode;
}
