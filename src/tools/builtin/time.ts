import { z } from "zod";
import { ToolError } from "../errors.js";
import { defineTool } from "../types.js";

const getCurrentTimeParametersSchema = z.object({
  timezone: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional IANA timezone name (for example, "UTC", "America/New_York", "Asia/Kolkata"). Defaults to UTC.',
    ),
});

function formatInTimezone(date: Date, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZoneName: "short",
  });

  return formatter.format(date);
}

export function createGetCurrentTimeTool(now: () => Date = () => new Date()) {
  return defineTool({
    name: "get_current_time",
    description: "Return the current date and time in ISO-8601 UTC and optional IANA timezone.",
    parameters: getCurrentTimeParametersSchema,
    riskLevel: "read_only",
    harmlessDemo: true,
    execute(input, context) {
      const current = now();
      const timeZone = input.timezone?.trim() || "UTC";

      let formatted: string;
      try {
        formatted = formatInTimezone(current, timeZone);
      } catch (error: unknown) {
        throw new ToolError(`Invalid IANA timezone "${timeZone}".`, {
          code: "invalid_arguments",
          toolName: "get_current_time",
          toolCallId: context.toolCallId,
          cause: error,
        });
      }

      return JSON.stringify({
        isoUtc: current.toISOString(),
        timezone: timeZone,
        formatted,
      });
    },
  });
}

export const getCurrentTimeTool = createGetCurrentTimeTool();
