/**
 * Shared types for the application configuration object
 * ({@link Config}, defined in `src/config/config.ts`).
 */

/** Identifier for a built-in AI provider. */
export type ServiceKey = "openai" | "lmstudio" | "ollama" | "llamacpp" | "custom" | "xai" | "openrouter";

/** A model entry as returned by a provider's `/models` (or `/api/tags`) endpoint. */
export interface ModelListItem {
  id?: string;
  name?: string;
  model?: string;
}

/** A single AI provider configuration. */
export interface ServiceConfig {
  baseUrl: string;
  apiKey: string;
  models: string[];
  /** Embedding models exposed by the provider, kept out of the chat `models` list. */
  embeddingModels?: string[];
  defaultModel: string;
  modelsFetching: boolean;
  /** OpenAI organization id, when applicable. */
  organization?: string | null;
  /** Providers default to enabled; set false to hide from selection. */
  enabled?: boolean;
  /** Present only on providers that filter their model list (openai, xai, openrouter). */
  _isChatModel?(modelId: string): boolean;
  /**
   * Why the last model fetch failed, in words a user can act on; cleared on
   * success. Set by the self-hosted/compatible providers.
   */
  lastFetchError?: string;
  /** Refreshes `models` from the provider and notifies the UI. */
  fetchAndUpdateModels(): Promise<void>;
}

/** The top-level config object plus its helper methods. */
export interface Config {
  defaultService: string;
  enableFunctionCalling: boolean;
  services: Record<string, ServiceConfig>;
  isServiceEnabled(serviceKey: string): boolean;
  normalizeServiceKey(serviceKey: string): string;
  getActiveService(): ServiceConfig;
  getApiKey(): string;
  getBaseUrl(): string;
  getDefaultModel(): string;
  getAvailableModels(): string[];
}
