import type { ModelInfo } from "./types.js";

export const GROQ_PROVIDER_ID = "groq";

/**
 * Curated catalog of Groq models documented as eligible on Groq's Free Plan
 * for coding and tool-calling workloads (verified against console.groq.com docs).
 *
 * Free-tier limits are per-organization and subject to change by Groq; verify
 * live account quotas at https://console.groq.com/settings/limits.
 */
export const GROQ_FREE_TIER_MODELS: readonly ModelInfo[] = [
  {
    provider: GROQ_PROVIDER_ID,
    id: "openai/gpt-oss-120b",
    name: "GPT-OSS 120B (Groq Free Tier)",
    contextWindow: 131_072,
    maxOutputTokens: 65_536,
    capabilities: {
      streaming: true,
      toolCalling: true,
      vision: false,
      reasoning: true,
    },
  },
  {
    provider: GROQ_PROVIDER_ID,
    id: "openai/gpt-oss-20b",
    name: "GPT-OSS 20B (Groq Free Tier)",
    contextWindow: 131_072,
    maxOutputTokens: 65_536,
    capabilities: {
      streaming: true,
      toolCalling: true,
      vision: false,
      reasoning: true,
    },
  },
  {
    provider: GROQ_PROVIDER_ID,
    id: "qwen/qwen3.8-27b",
    name: "Qwen 3.8 27B (Groq Free Tier)",
    contextWindow: 131_072,
    maxOutputTokens: 32_768,
    capabilities: {
      streaming: true,
      toolCalling: true,
      vision: true,
      reasoning: true,
    },
  },
];

export function findModelById(
  catalog: readonly ModelInfo[],
  modelId: string,
): ModelInfo | undefined {
  return catalog.find((model) => model.id === modelId);
}

export function getGroqFreeTierModel(
  modelId: string,
  catalog: readonly ModelInfo[] = GROQ_FREE_TIER_MODELS,
): ModelInfo | undefined {
  return findModelById(catalog, modelId);
}
