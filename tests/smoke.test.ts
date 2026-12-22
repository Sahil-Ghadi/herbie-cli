import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runCli } from "../src/cli/index.js";
import { APP_NAME, APP_VERSION, formatVersionBanner, getAppInfo } from "../src/index.js";

describe("project setup smoke tests", () => {
  it("exports valid application metadata", () => {
    const appInfoSchema = z.object({
      name: z.string().min(1),
      version: z.string().regex(/^\d+\.\d+\.\d+$/),
    });

    const parsed = appInfoSchema.parse(getAppInfo());

    expect(parsed.name).toBe(APP_NAME);
    expect(parsed.version).toBe(APP_VERSION);
    expect(formatVersionBanner(parsed)).toBe(`${APP_NAME} v${APP_VERSION}`);
  });

  it("prints version when invoked with --version", () => {
    const lines: string[] = [];
    const exitCode = runCli(["--version"], {
      writeLine: (line) => {
        lines.push(line);
      },
    });

    expect(exitCode).toBe(0);
    expect(lines).toEqual([formatVersionBanner()]);
  });

  it("prints initialization banner with no arguments", () => {
    const lines: string[] = [];
    const exitCode = runCli([], {
      writeLine: (line) => {
        lines.push(line);
      },
    });

    expect(exitCode).toBe(0);
    expect(lines[0]).toContain(formatVersionBanner());
  });
});
