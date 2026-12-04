/**
 * Responses client configuration helpers.
 *
 * @remarks
 * Provides the request defaults and the selectors for the active service, model,
 * base URL, and API key.
 */

import { elements } from "../../init/state.ts";
import { config } from "../../../config/config.ts";
import { isLocalService } from "../providers.ts";

/** Default model used when no model has been selected. */
export const DEFAULT_MODEL = "gpt-5-mini";

/** Default response verbosity. */
export const DEFAULT_VERBOSITY = "medium";

/** Default reasoning effort. */
export const DEFAULT_REASONING_EFFORT = "low";

/**
 * Reports whether a service is configured and enabled — via
 * `config.isServiceEnabled` when available, else the service's `enabled` flag.
 * Returns `false` for a missing key or unconfigured services.
 */
function isConfiguredServiceEnabled(serviceKey: string | null | undefined): boolean {
  if (!serviceKey || !config || !config.services) {
    return false;
  }
  if (typeof config.isServiceEnabled === "function") {
    return config.isServiceEnabled(serviceKey);
  }
  const service = config.services[serviceKey];
  return Boolean(service && service.enabled !== false);
}

/**
 * Picks a fallback service when no valid selection/default exists: prefers
 * `openai`, else the first enabled configured service, else `"openai"`.
 */
function getFallbackServiceKey(): string {
  if (isConfiguredServiceEnabled("openai")) {
    return "openai";
  }
  const services = config && config.services;
  if (!services) {
    return "openai";
  }
  return Object.keys(services).find(isConfiguredServiceEnabled) || "openai";
}

/**
 * Reports whether a model-selector value is a real model id rather than one of
 * the placeholder entries the dropdown can hold: the option sentinels written
 * by `updateModelSelector` ("loading", "no-models", "error") and the
 * placeholder strings providers store in their model lists while a fetch is
 * pending or failed ("Error: …", "No models…", "Set API key…").
 */
export function isSelectableModelId(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() === "") {
    return false;
  }
  if (value === "loading" || value === "no-models" || value === "error") {
    return false;
  }
  return !value.startsWith("Error") && !value.startsWith("No models") && !value.startsWith("Set API key") && !value.startsWith("Set base URL");
}

/**
 * The name to show for a model id.
 *
 * @remarks
 * llama-server reports a model started without `--alias` under its file path
 * (`/home/me/models/Qwen3-8B-Q4_K_M.gguf`, or a Windows `C:\\...` path), which
 * is unreadable in a dropdown or a message footer. A path-like id is shown as
 * its file name without the `.gguf` extension. Everything else is returned
 * unchanged — `qwen/qwen3-8b` style ids are names, not paths. The id itself is
 * still what requests send.
 */
export function modelDisplayName(modelId: string): string {
  const id = (modelId || "").trim();
  const pathLike = /^(?:[a-z]:[\\/]|[\\/]|~[\\/]|\.{1,2}[\\/])/i.test(id) || id.includes("\\") || /\.gguf$/i.test(id);
  if (!pathLike) {
    return id;
  }
  const base = id.split(/[\\/]/).filter(Boolean).pop() || id;
  return base.replace(/\.gguf$/i, "") || base;
}

/**
 * Returns the currently selected model, falling back to the configured
 * default model and finally {@link DEFAULT_MODEL}.
 */
export function getActiveModel(): string {
  if (elements.modelSelector && isSelectableModelId(elements.modelSelector.value)) {
    return elements.modelSelector.value;
  }
  if (config && typeof config.getDefaultModel === "function") {
    return config.getDefaultModel();
  }
  return DEFAULT_MODEL;
}

/**
 * Returns the active service key, preferring the user selection when that
 * service is enabled, then the configured default, then the first enabled
 * service ({@link getFallbackServiceKey}).
 */
export function getActiveServiceKey(): string {
  const selectedService = elements.serviceSelector && elements.serviceSelector.value;
  if (selectedService && isConfiguredServiceEnabled(selectedService)) {
    return selectedService;
  }
  if (config && typeof config.defaultService === "string" && isConfiguredServiceEnabled(config.defaultService)) {
    return config.defaultService;
  }
  return getFallbackServiceKey();
}

/**
 * Resolves the API key for the active service. Returns the trimmed key when
 * present, `null` for local services that need no key, and throws with a
 * user-facing message when a cloud service is missing its key.
 *
 * @returns The trimmed API key, or `null` for local services.
 * @throws If the API configuration is unavailable or a required key is missing.
 */
export function ensureApiKey(): string | null {
  if (!config || typeof config.getApiKey !== "function") {
    throw new Error("API configuration is unavailable.");
  }
  const activeServiceKey = getActiveServiceKey();
  const key = config.getApiKey();
  const trimmed = typeof key === "string" ? key.trim() : "";
  if (trimmed) {
    return trimmed;
  }
  if (isLocalService(activeServiceKey)) {
    return null;
  }
  const friendlyName = (() => {
    if (activeServiceKey === "openai") return "OpenAI";
    if (activeServiceKey === "xai") return "xAI";
    if (activeServiceKey === "openrouter") return "OpenRouter";
    return activeServiceKey
      ? activeServiceKey.charAt(0).toUpperCase() + activeServiceKey.slice(1)
      : "OpenAI";
  })();
  throw new Error(`Add your ${friendlyName} API key in Settings → API Keys.`);
}

/**
 * Returns the active service base URL with any trailing slashes removed.
 *
 * @throws If the base URL is not configured or empty.
 */
export function getBaseUrl(): string {
  if (!config || typeof config.getBaseUrl !== "function") {
    throw new Error("API base URL is not configured.");
  }
  const baseUrl = config.getBaseUrl();
  if (!baseUrl) {
    throw new Error("API base URL is empty.");
  }
  return baseUrl.replace(/\/+$/, "");
}

/**
 * Reports whether a model accepts a reasoning-effort parameter. GPT-4 models
 * do not; Grok models only when they are "fast" variants; all others do.
 *
 * @param modelName - Model to check; defaults to the active model.
 * @returns `true` when the model accepts a reasoning-effort parameter.
 */
export function supportsReasoningEffort(modelName: string | null = null): boolean {
  const model = String(modelName || getActiveModel() || "").toLowerCase();
  if (!model) {
    return true;
  }
  if (model.startsWith("gpt-4")) {
    return false;
  }
  if (model.startsWith("grok")) {
    return model.includes("fast");
  }
  return true;
}
