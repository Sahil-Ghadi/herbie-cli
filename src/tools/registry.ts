import { z } from "zod";
import type { JsonObject } from "../core/messages.js";
import { isJsonObject } from "../providers/shared/json.js";
import type { ToolDefinition } from "../providers/types.js";
import { ToolError } from "./errors.js";
import type { RegisteredTool, Tool } from "./types.js";

const TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

interface ToolRegistryEntry {
  readonly tool: RegisteredTool;
  readonly providerDefinition: ToolDefinition;
}

/**
 * Converts a Zod object schema into a provider-compatible JSON Schema `JsonObject`.
 * Strips top-level `$schema` metadata that some LLM APIs reject.
 */
export function zodSchemaToProviderJsonSchema(schema: z.ZodType, toolName: string): JsonObject {
  let rawSchema: unknown;
  try {
    rawSchema = z.toJSONSchema(schema, { unrepresentable: "throw" });
  } catch (error: unknown) {
    throw new ToolError(
      `Failed to convert Zod parameter schema to JSON Schema for tool "${toolName}".`,
      {
        code: "invalid_tool_definition",
        toolName,
        cause: error,
      },
    );
  }

  if (typeof rawSchema !== "object" || rawSchema === null || Array.isArray(rawSchema)) {
    throw new ToolError(
      `Parameter schema for tool "${toolName}" must produce a JSON Schema object.`,
      {
        code: "invalid_tool_definition",
        toolName,
      },
    );
  }

  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawSchema as Record<string, unknown>)) {
    if (key === "$schema") {
      continue;
    }
    cleaned[key] = value;
  }

  if (cleaned.type !== "object") {
    throw new ToolError(
      `Parameter schema for tool "${toolName}" must have top-level JSON Schema type "object" (received "${String(cleaned.type)}").`,
      {
        code: "invalid_tool_definition",
        toolName,
      },
    );
  }

  if (!isJsonObject(cleaned)) {
    throw new ToolError(
      `Converted JSON Schema for tool "${toolName}" contains non-JSON-compatible values.`,
      {
        code: "invalid_tool_definition",
        toolName,
      },
    );
  }

  return cleaned;
}

export class ToolRegistry {
  private readonly entries = new Map<string, ToolRegistryEntry>();

  register<TInput>(tool: Tool<TInput>): void {
    const name = tool.name;
    if (!name || !TOOL_NAME_PATTERN.test(name)) {
      throw new ToolError(
        `Invalid tool name "${name}". Tool names must start with a letter and contain only letters, digits, underscores, or hyphens (max 64 chars).`,
        {
          code: "invalid_tool_definition",
          toolName: name,
        },
      );
    }

    const description = tool.description.trim();
    if (description.length === 0) {
      throw new ToolError(`Tool "${name}" must provide a non-empty description.`, {
        code: "invalid_tool_definition",
        toolName: name,
      });
    }

    if (this.entries.has(name)) {
      throw new ToolError(`Tool "${name}" is already registered.`, {
        code: "duplicate_tool",
        toolName: name,
      });
    }

    const parameters = zodSchemaToProviderJsonSchema(tool.parameters, name);

    const registered: RegisteredTool = {
      name,
      description,
      parameters: tool.parameters,
      riskLevel: tool.riskLevel,
      harmlessDemo: tool.harmlessDemo === true,
      execute: (input, context) => tool.execute(input as TInput, context),
    };

    const providerDefinition: ToolDefinition = {
      name,
      description,
      parameters,
    };

    this.entries.set(name, { tool: registered, providerDefinition });
  }

  get(name: string): RegisteredTool | undefined {
    return this.entries.get(name)?.tool;
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  list(): readonly RegisteredTool[] {
    return Array.from(this.entries.values(), (entry) => entry.tool);
  }

  unregister(name: string): boolean {
    return this.entries.delete(name);
  }

  toProviderDefinitions(): readonly ToolDefinition[] {
    return Array.from(this.entries.values(), (entry) => entry.providerDefinition);
  }
}
