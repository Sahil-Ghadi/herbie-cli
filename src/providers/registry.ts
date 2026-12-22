import type { LLMProvider } from "./types.js";

export class ProviderRegistry {
  private readonly providers = new Map<string, LLMProvider>();

  register(provider: LLMProvider): void {
    if (!provider.id.trim()) {
      throw new Error("Provider ID cannot be empty");
    }

    if (provider.id !== provider.id.trim()) {
      throw new Error("Provider ID cannot contain surrounding whitespace");
    }

    if (this.providers.has(provider.id)) {
      throw new Error(`Provider already registered: ${provider.id}`);
    }

    this.providers.set(provider.id, provider);
  }

  get(id: string): LLMProvider {
    const provider = this.providers.get(id);

    if (!provider) {
      throw new Error(`Provider not registered: ${id}`);
    }

    return provider;
  }

  has(id: string): boolean {
    return this.providers.has(id);
  }

  list(): readonly LLMProvider[] {
    return Array.from(this.providers.values());
  }

  unregister(id: string): boolean {
    return this.providers.delete(id);
  }
}
