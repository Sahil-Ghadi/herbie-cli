import type { JsonObject, JsonValue, ToolArguments } from "../../core/messages.js";

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }

  if (typeof value === "number") {
    return Number.isFinite(value);
  }

  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }

  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return false;
    }
    return Object.values(value as Record<string, unknown>).every(isJsonValue);
  }

  return false;
}

export function isJsonObject(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return false;
  }

  return Object.values(value as Record<string, unknown>).every(isJsonValue);
}

export function parseToolArgumentsFromString(raw: string): ToolArguments {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      status: "invalid",
      raw,
      error: "Tool arguments string is empty",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error: unknown) {
    return {
      status: "invalid",
      raw,
      error: error instanceof Error ? error.message : "Invalid JSON tool arguments",
    };
  }

  if (!isJsonObject(parsed)) {
    return {
      status: "invalid",
      raw,
      error: "Tool arguments must decode to a JSON object",
    };
  }

  return {
    status: "parsed",
    value: parsed,
  };
}

export function parseToolArgumentsFromUnknown(raw: unknown): ToolArguments {
  if (typeof raw === "string") {
    return parseToolArgumentsFromString(raw);
  }

  if (isJsonObject(raw)) {
    return {
      status: "parsed",
      value: raw,
    };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(raw) ?? String(raw);
  } catch {
    serialized = String(raw);
  }

  return {
    status: "invalid",
    raw: serialized,
    error: "Tool arguments must be a valid JSON object",
  };
}
