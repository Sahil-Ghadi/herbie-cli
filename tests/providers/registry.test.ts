import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "../../src/providers/registry.js";
import type { LLMProvider, ProviderRequest, ProviderResponse } from "../../src/providers/types.js";

function createMockProvider(id: string, name = `Mock ${id}`): LLMProvider {
  return {
    id,
    name,
    async generate(request: ProviderRequest): Promise<ProviderResponse> {
      return {
        model: request.model,
        finishReason: "stop",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `response from ${id}` }],
        },
      };
    },
  };
}

describe("ProviderRegistry", () => {
  it("registers and retrieves a mock provider by ID", async () => {
    const registry = new ProviderRegistry();
    const mockProvider = createMockProvider("mock-openai", "Mock OpenAI");

    registry.register(mockProvider);

    const retrieved = registry.get("mock-openai");
    expect(retrieved).toBe(mockProvider);

    const response = await retrieved.generate({
      model: { provider: "mock-openai", id: "mock-gpt" },
      context: {
        systemPrompt: "Be concise.",
        messages: [{ role: "user", content: [{ type: "text", text: "Ping" }] }],
      },
    });
    expect(response.message.content).toEqual([{ type: "text", text: "response from mock-openai" }]);
  });

  it("rejects duplicate provider registration without overwriting the existing provider", () => {
    const registry = new ProviderRegistry();
    const first = createMockProvider("anthropic", "Anthropic First");
    const duplicate = createMockProvider("anthropic", "Anthropic Duplicate");

    registry.register(first);

    expect(() => registry.register(duplicate)).toThrow("Provider already registered: anthropic");
    expect(registry.get("anthropic")).toBe(first);
    expect(registry.list()).toHaveLength(1);
  });

  it("rejects empty, whitespace-only, or untrimmed provider IDs", () => {
    const registry = new ProviderRegistry();

    expect(() => registry.register(createMockProvider(""))).toThrow("Provider ID cannot be empty");
    expect(() => registry.register(createMockProvider("   "))).toThrow(
      "Provider ID cannot be empty",
    );
    expect(() => registry.register(createMockProvider("\t\n"))).toThrow(
      "Provider ID cannot be empty",
    );
    expect(() => registry.register(createMockProvider(" groq "))).toThrow(
      "Provider ID cannot contain surrounding whitespace",
    );

    expect(registry.list()).toEqual([]);
  });

  it("throws when retrieving a missing provider", () => {
    const registry = new ProviderRegistry();

    expect(() => registry.get("nonexistent")).toThrow("Provider not registered: nonexistent");
  });

  it("lists multiple registered providers as a fresh snapshot", () => {
    const registry = new ProviderRegistry();
    const alpha = createMockProvider("alpha");
    const beta = createMockProvider("beta");
    const gamma = createMockProvider("gamma");

    registry.register(alpha);
    registry.register(beta);
    registry.register(gamma);

    const firstSnapshot = registry.list();
    const secondSnapshot = registry.list();

    expect(firstSnapshot).toEqual([alpha, beta, gamma]);
    expect(firstSnapshot).not.toBe(secondSnapshot);
  });

  it("checks provider existence with has()", () => {
    const registry = new ProviderRegistry();
    const provider = createMockProvider("google");

    expect(registry.has("google")).toBe(false);
    expect(registry.has("")).toBe(false);

    registry.register(provider);

    expect(registry.has("google")).toBe(true);
    expect(registry.has("other")).toBe(false);
  });

  it("unregisters existing providers, returns false for missing IDs, and allows re-registration", () => {
    const registry = new ProviderRegistry();
    const original = createMockProvider("local", "Local V1");
    const replacement = createMockProvider("local", "Local V2");

    expect(registry.unregister("local")).toBe(false);

    registry.register(original);
    expect(registry.unregister("local")).toBe(true);
    expect(registry.unregister("local")).toBe(false);
    expect(registry.has("local")).toBe(false);
    expect(() => registry.get("local")).toThrow("Provider not registered: local");

    registry.register(replacement);
    expect(registry.get("local")).toBe(replacement);
  });

  it("isolates state across separate registry instances", () => {
    const registryA = new ProviderRegistry();
    const registryB = new ProviderRegistry();

    const providerA = createMockProvider("shared-id", "Provider A");
    const providerB = createMockProvider("shared-id", "Provider B");
    const onlyInA = createMockProvider("only-a");

    registryA.register(providerA);
    registryA.register(onlyInA);
    registryB.register(providerB);

    expect(registryA.get("shared-id")).toBe(providerA);
    expect(registryB.get("shared-id")).toBe(providerB);
    expect(registryA.has("only-a")).toBe(true);
    expect(registryB.has("only-a")).toBe(false);
    expect(registryA.list()).toEqual([providerA, onlyInA]);
    expect(registryB.list()).toEqual([providerB]);

    registryA.unregister("shared-id");
    expect(registryA.has("shared-id")).toBe(false);
    expect(registryB.has("shared-id")).toBe(true);
  });
});
