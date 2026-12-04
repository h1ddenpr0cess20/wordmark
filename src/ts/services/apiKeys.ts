/**
 * API key and local-provider URL management for the settings UI.
 *
 * @remarks
 * Wires the API-keys settings tab: reads/writes keys and the base URLs of the
 * self-hosted/compatible servers (LM Studio, Ollama, llama.cpp, and a custom
 * OpenAI-compatible endpoint) to localStorage, mirrors them onto the
 * {@link config} object, and refreshes dependent UI (model selector, tool
 * settings, feature status).
 *
 * These servers carry an optional key of their own, saved from their block
 * alongside the base URL rather than with the cloud keys, since it is a
 * property of that server.
 */

import { icon } from "../utils/icons.ts";
import { updateFeatureStatus, updateModelSelector } from "../components/settings.ts";
import { refreshToolSettingsUI } from "../components/tools.ts";
import { config } from "../../config/config.ts";
import { isSelectableModelId, modelDisplayName } from "./api/clientConfig.ts";
import { state } from "../init/state.ts";
import {
  API_KEYS_STORAGE_PREFIX,
  SERVER_URL_STORAGE_KEYS,
  loadApiKeysIntoConfig,
  loadLocalServerUrlsIntoConfig,
  serviceBaseUrlFromStored,
} from "./apiKeyStorage.ts";
import { STORAGE_KEYS } from "../utils/storage/storage.ts";
import { isLocalService } from "./providers.ts";
import { EMBEDDING_MODEL_STORAGE_KEY } from "./embeddings.ts";
import { uiHooks } from "../init/uiHooks.ts";
import { normalizeServerBaseUrl } from "../utils/utils.ts";
import { showInlineStatus } from "../utils/inlineStatus.ts";
import { createScopedLogger } from "../utils/logger.ts";

const logApiKeys = createScopedLogger("api-keys");

const API_KEYS_INIT_MAX_RETRIES = 40;
const API_KEYS_INIT_RETRY_DELAY = 150;

const apiKeyInputs: Record<string, HTMLInputElement | null> = {
  openai: null,
  xai: null,
  openrouter: null,
};

/**
 * A settings block for a server with a user-supplied base URL. Element ids
 * follow one pattern from `idPrefix`: `<prefix>-server-url`, `<prefix>-api-key`,
 * `save-<prefix>-url`, `<prefix>-model` (when `hasModelInput`), and the
 * `.<prefix>-action-buttons` status anchor.
 */
interface ServerSettingsForm {
  serviceKey: string;
  idPrefix: string;
  label: string;
  hasModelInput?: boolean;
  url: HTMLInputElement | null;
  key: HTMLInputElement | null;
  model: HTMLInputElement | null;
  save: HTMLElement | null;
}

const SERVER_FORMS: ServerSettingsForm[] = [
  { serviceKey: "lmstudio", idPrefix: "lmstudio", label: "LM Studio" },
  { serviceKey: "ollama", idPrefix: "ollama", label: "Ollama" },
  { serviceKey: "llamacpp", idPrefix: "llamacpp", label: "llama.cpp" },
  { serviceKey: "custom", idPrefix: "custom", label: "Custom endpoint", hasModelInput: true },
].map(form => ({ ...form, url: null, key: null, model: null, save: null }));

let saveApiKeysButton: HTMLElement | null = null;
let embeddingModelSelect: HTMLSelectElement | null = null;
let apiKeysEventHandlersApplied = false;
let shownApiKeyWarnings: Set<string> | null = null;

/** Refreshes the tool-settings UI and feature status after a key change. */
function refreshApiDependentUi() {
  try {
    refreshToolSettingsUI();
  } catch (error) {
    console.error("Failed to refresh tool settings UI:", error);
  }

  try {
    updateFeatureStatus();
  } catch (error) {
    console.error("Failed to update feature status after API key change:", error);
  }
}

/**
 * Caches the API-keys tab DOM elements, binds their handlers once, and loads
 * stored values.
 *
 * @remarks
 * The settings panels load asynchronously, so this retries on a short interval
 * (up to {@link API_KEYS_INIT_MAX_RETRIES}) until the essential elements exist.
 *
 * @param retryCount - Internal retry counter; omit on the initial call.
 */
function initApiKeys(retryCount: number = 0) {
  const openaiInput = document.getElementById("openai-api-key") as HTMLInputElement | null;
  const xaiInput = document.getElementById("xai-api-key") as HTMLInputElement | null;
  const openrouterInput = document.getElementById("openrouter-api-key") as HTMLInputElement | null;
  const saveKeysButton = document.getElementById("save-api-keys");
  const embeddingSelect = document.getElementById("embedding-model") as HTMLSelectElement | null;
  const serverUrlInputs = SERVER_FORMS.map(form => document.getElementById(`${form.idPrefix}-server-url`));

  const essentialReady = Boolean(saveKeysButton && (openaiInput || xaiInput || openrouterInput || serverUrlInputs.some(Boolean)));

  if (!essentialReady) {
    if (retryCount < API_KEYS_INIT_MAX_RETRIES) {
      setTimeout(() => initApiKeys(retryCount + 1), API_KEYS_INIT_RETRY_DELAY);
    } else if (state.verboseLogging) {
      console.warn("API Keys UI not ready after maximum retries; will retry on next init call.");
    }
    return;
  }

  apiKeyInputs.openai = openaiInput;
  apiKeyInputs.xai = xaiInput;
  apiKeyInputs.openrouter = openrouterInput;
  saveApiKeysButton = saveKeysButton;
  for (const form of SERVER_FORMS) {
    form.url = document.getElementById(`${form.idPrefix}-server-url`) as HTMLInputElement | null;
    form.key = document.getElementById(`${form.idPrefix}-api-key`) as HTMLInputElement | null;
    form.model = form.hasModelInput
      ? document.getElementById(`${form.idPrefix}-model`) as HTMLInputElement | null
      : null;
    form.save = document.getElementById(`save-${form.idPrefix}-url`);
  }
  embeddingModelSelect = embeddingSelect;

  if (!apiKeysEventHandlersApplied) {
    Object.values(apiKeyInputs).forEach(input => {
      if (input) {
        input.addEventListener("click", (event: Event) => {
          event.stopPropagation();
        });
      }
    });

    for (const input of SERVER_FORMS.flatMap(form => [form.url, form.key, form.model])) {
      if (input) {
        input.addEventListener("click", (event: Event) => {
          event.stopPropagation();
        });
      }
    }
    if (embeddingModelSelect) {
      embeddingModelSelect.addEventListener("click", (event: Event) => {
        event.stopPropagation();
      });
      embeddingModelSelect.addEventListener("change", () => {
        try {
          localStorage.setItem(EMBEDDING_MODEL_STORAGE_KEY, embeddingModelSelect!.value);
        } catch (error) {
          console.error("Failed to save embedding model:", error);
        }
      });
    }

    const toggleButtons = document.querySelectorAll<HTMLElement>(".toggle-password");
    toggleButtons.forEach(button => {
      button.addEventListener("click", function(event) {
        event.preventDefault();
        event.stopPropagation();

        const inputId = this.getAttribute("data-for");
        const input = inputId ? document.getElementById(inputId) : null;

        if (input && input.classList) {
          if (input.classList.contains("masked")) {
            input.classList.remove("masked");
            this.innerHTML = icon("eye-off", { width: 16, height: 16 });
          } else {
            input.classList.add("masked");
            this.innerHTML = icon("eye", { width: 16, height: 16 });
          }
        }
      });
    });

    if (saveApiKeysButton) {
      saveApiKeysButton.addEventListener("click", (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        saveApiKeys();
      });
    }

    for (const form of SERVER_FORMS) {
      form.save?.addEventListener("click", (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        void saveLocalServerSettings(form);
      });
    }

    apiKeysEventHandlersApplied = true;
  }

  loadApiKeys();
};

/**
 * Persists a local provider's optional API key: stores it under the same
 * per-service prefix the cloud keys use and mirrors it onto the config. A blank
 * field clears the key, since the common case is a server that wants none.
 *
 * @returns Whether a key is now set, for the status note.
 */
function saveLocalServerApiKey(keyInput: HTMLInputElement | null, serviceKey: string): boolean {
  if (!keyInput) {
    return Boolean(config?.services?.[serviceKey]?.apiKey);
  }
  const value = keyInput.value ? keyInput.value.trim() : "";
  if (value) {
    localStorage.setItem(`${API_KEYS_STORAGE_PREFIX}${serviceKey}`, value);
  } else {
    localStorage.removeItem(`${API_KEYS_STORAGE_PREFIX}${serviceKey}`);
  }
  if (config && config.services && config.services[serviceKey]) {
    config.services[serviceKey].apiKey = value;
  }
  return Boolean(value);
}

/**
 * Normalizes a server URL typed into a settings block for storage.
 *
 * @remarks
 * Local servers are stored without the `/v1` API prefix (it is appended when
 * the URL is used). A custom endpoint's URL is stored as entered, minus
 * trailing slashes, since its prefix is part of what the user is telling us.
 *
 * A URL typed without a scheme is taken as `http://`.
 *
 * @returns The URL to store, or `null` when it is not an http(s) URL.
 */
export function normalizeServerUrlInput(serviceKey: string, raw: string): string | null {
  let trimmed = raw.trim();
  // "localhost:1234" or "192.168.1.5:8080" without a scheme means plain http.
  if (trimmed && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    trimmed = `http://${trimmed}`;
  }
  const value = serviceKey === "custom"
    ? trimmed.replace(/\/+$/, "")
    : normalizeServerBaseUrl(trimmed);
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
  } catch {
    return null;
  }
  return value;
}

/**
 * Persists a server block's settings: normalizes and stores the base URL,
 * mirrors it onto the config, saves the optional API key (and typed model for
 * the custom endpoint), refreshes the model list, and shows a status note.
 *
 * @remarks
 * The key is saved before the model fetch so the refreshed request carries it,
 * which is also how a wrong key surfaces immediately as a failed fetch.
 */
async function saveLocalServerSettings(form: ServerSettingsForm) {
  const { serviceKey, label } = form;
  const statusClass = `${form.idPrefix}-status`;
  const anchorSelector = `.${form.idPrefix}-action-buttons`;
  const storageKey = SERVER_URL_STORAGE_KEYS[serviceKey];
  try {
    const serverUrl = form.url && form.url.value ? normalizeServerUrlInput(serviceKey, form.url.value) : null;
    if (!serverUrl || !storageKey) {
      showInlineStatus(statusClass, anchorSelector, `Please enter a valid ${label} base URL (http:// or https://)`, "error");
      return;
    }

    localStorage.setItem(storageKey, serverUrl);
    form.url!.value = serverUrl;

    const hasKey = saveLocalServerApiKey(form.key, serviceKey);

    if (form.model) {
      const model = form.model.value.trim();
      if (model) {
        localStorage.setItem(STORAGE_KEYS.customModel, model);
      } else {
        localStorage.removeItem(STORAGE_KEYS.customModel);
      }
    }

    logApiKeys(`${label} settings saved to localStorage:`, serverUrl, hasKey ? "(with API key)" : "(no API key)");
    refreshApiDependentUi();

    const service = config && config.services && config.services[serviceKey];
    if (!service || typeof service.fetchAndUpdateModels !== "function") {
      showInlineStatus(statusClass, anchorSelector, `${label} settings saved.`, "success");
      return;
    }
    service.baseUrl = serviceBaseUrlFromStored(serviceKey, serverUrl);

    // "Saved" alone said nothing about whether the server can actually be
    // used, and a failed connection then surfaced nowhere. The status reports
    // what connecting found, with the reason when it did not work.
    showInlineStatus(statusClass, anchorSelector, `Saved. Connecting to ${label}…`, "success");
    try {
      await service.fetchAndUpdateModels();
    } catch (error) {
      console.error(`Error fetching ${label} models after URL update:`, error);
    }
    refreshApiDependentUi();
    const usable = (service.models || []).filter(isSelectableModelId);
    if (usable.length > 0) {
      const active = config.defaultService === serviceKey;
      showInlineStatus(
        statusClass,
        anchorSelector,
        `Connected to ${label}: ${usable.length} model${usable.length === 1 ? "" : "s"} available.${active ? "" : " Select it under Settings → Model."}`,
        "success",
      );
    } else {
      const reason = service.lastFetchError
        || (service.models?.[0] && !String(service.models[0]).startsWith("Error") ? String(service.models[0]) : "")
        || `Could not load models from ${label}. Check that the server is running at that address.`;
      // Kept up long enough to read: it is a diagnosis, not a confirmation.
      showInlineStatus(statusClass, anchorSelector, `Saved, but ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`, "error", 30000);
    }
  } catch (error) {
    console.error(`Error saving ${label} settings:`, error);
    showInlineStatus(statusClass, anchorSelector, `Error saving ${label} settings`, "error");
  }
}

/**
 * Populates a server block from localStorage (mirroring the URL onto the
 * config and refreshing models), or, when nothing is stored, back-fills the
 * URL input from the config's existing base URL (with `/v1` stripped for the
 * local servers). The optional API key field is filled from the same
 * per-service storage the cloud keys use.
 */
function loadLocalServerSettings(form: ServerSettingsForm) {
  const { serviceKey, label } = form;
  const service = config && config.services && config.services[serviceKey];
  if (form.key) {
    const storedKey = localStorage.getItem(`${API_KEYS_STORAGE_PREFIX}${serviceKey}`);
    if (storedKey) {
      form.key.value = storedKey;
      if (service) {
        service.apiKey = storedKey;
      }
    } else {
      form.key.value = service?.apiKey || "";
    }
  }
  if (form.model) {
    form.model.value = localStorage.getItem(STORAGE_KEYS.customModel) || "";
  }
  if (!form.url) return;
  const storageKey = SERVER_URL_STORAGE_KEYS[serviceKey];
  const storedUrl = storageKey ? localStorage.getItem(storageKey) : null;
  if (storedUrl) {
    form.url.value = storedUrl;
    if (service) {
      service.baseUrl = serviceBaseUrlFromStored(serviceKey, storedUrl);
      if (typeof service.fetchAndUpdateModels === "function") {
        service.fetchAndUpdateModels().catch((error: unknown) => {
          console.error(`Error fetching ${label} models on load:`, error);
        });
      }
    }
  } else if (service && service.baseUrl) {
    form.url.value = serviceKey === "custom" ? service.baseUrl : service.baseUrl.replace(/\/v1$/, "");
  }
}

/**
 * Rebuilds the embedding-model dropdown for the active provider.
 *
 * @remarks
 * Enabled only when the active service is a self-hosted/compatible provider
 * that reported at least one embedding model; otherwise it is grayed
 * out. Options are an auto-detect default plus every embedding model the
 * provider listed; a stored model missing from the list is kept as an option
 * since it is still the one {@link resolveEmbeddingModel} will use.
 */
function refreshEmbeddingModelUI() {
  const select = embeddingModelSelect
    || (document.getElementById("embedding-model") as HTMLSelectElement | null);
  if (!select) {
    return;
  }

  const serviceKey = config?.defaultService;
  const service = serviceKey ? config?.services?.[serviceKey] : null;
  const local = isLocalService(serviceKey);
  const embeddingModels = local && Array.isArray(service?.embeddingModels)
    ? service.embeddingModels.filter((m): m is string => typeof m === "string" && m.length > 0)
    : [];

  let stored = "";
  try {
    stored = localStorage.getItem(EMBEDDING_MODEL_STORAGE_KEY)?.trim() || "";
  } catch {
    stored = "";
  }

  const options = local && stored && !embeddingModels.includes(stored)
    ? [stored, ...embeddingModels]
    : embeddingModels;

  select.innerHTML = "";
  const autoOption = document.createElement("option");
  autoOption.value = "";
  autoOption.textContent = "Auto-detect";
  select.appendChild(autoOption);
  for (const model of options) {
    const option = document.createElement("option");
    option.value = model;
    option.textContent = modelDisplayName(model);
    select.appendChild(option);
  }
  select.value = local ? stored : "";
  select.disabled = options.length === 0;
}

uiHooks.refreshEmbeddingModelUI = refreshEmbeddingModelUI;

/**
 * Persists the entered API keys, mirrors them onto the config, refreshes
 * dependent UI, and fetches models for the active service.
 */
function saveApiKeys() {
  try {
    for (const [service, input] of Object.entries(apiKeyInputs)) {
      if (!input) {
        continue;
      }

      const value = input.value ? input.value.trim() : "";

      if (value) {
        localStorage.setItem(`${API_KEYS_STORAGE_PREFIX}${service}`, value);
      } else {
        localStorage.removeItem(`${API_KEYS_STORAGE_PREFIX}${service}`);
      }

      if (config && config.services && config.services[service]) {
        config.services[service].apiKey = value;
      }
    }

    refreshApiDependentUi();

    showApiKeyStatus("API Keys saved successfully!", "success");

    const activeKey = config?.defaultService;
    const activeService = activeKey ? config?.services?.[activeKey] : null;
    if (activeService && typeof activeService.fetchAndUpdateModels === "function") {
      activeService.fetchAndUpdateModels().then(() => {
        updateModelSelector();

      }).catch(err => {
        console.error("Failed to fetch models after saving API keys:", err);
        updateModelSelector();

        refreshApiDependentUi();
      });
    } else {
      updateModelSelector();

    }

    logApiKeys("API keys saved to localStorage");
  } catch (error) {
    console.error("Error saving API keys:", error);
    showApiKeyStatus("Error saving API keys", "error");
  }
};

/**
 * Populates the API-key inputs and local-provider URL fields from localStorage,
 * falling back to any values already present on the config.
 */
function loadApiKeys() {
  try {
    for (const [service, input] of Object.entries(apiKeyInputs)) {
      if (input) {
        const storedKey = localStorage.getItem(`${API_KEYS_STORAGE_PREFIX}${service}`);

        if (storedKey) {
          input.value = storedKey;

          if (config && config.services && config.services[service]) {
            config.services[service].apiKey = storedKey;
          }
        } else if (config && config.services && config.services[service] && config.services[service].apiKey) {
          input.value = config.services[service].apiKey;
        }
      }
    }
    SERVER_FORMS.forEach(loadLocalServerSettings);
    refreshEmbeddingModelUI();
    logApiKeys("API keys loaded from localStorage");

    refreshApiDependentUi();
  } catch (error) {
    console.error("Error loading API keys:", error);
  }
};

/**
 * Ensures stored API keys are loaded into the config and inputs.
 *
 * @remarks
 * Populates the config from localStorage independently of the DOM (so key
 * presence is correct before inputs are cached), then syncs the inputs if they
 * exist. Skips the missing-key warning for local providers that need no key.
 */
function ensureApiKeysLoaded() {
  loadApiKeysIntoConfig();
  loadLocalServerUrlsIntoConfig();

  loadApiKeys();

  if (!config || !config.services) {
    return;
  }

  const service = config.defaultService;

  if (isLocalService(service)) {
    return;
  }

  shownApiKeyWarnings = shownApiKeyWarnings || new Set();
};

/**
 * Shows a transient status message in the API-keys tab.
 *
 * @param message - Text to display.
 * @param type - Status tone, `"success"` or `"error"`.
 */
function showApiKeyStatus(message: string, type: string = "success") {
  showInlineStatus("api-keys-status", ".api-keys-action-buttons", message, type);
};

export {
  initApiKeys,
  saveApiKeys,
  loadApiKeys,
  ensureApiKeysLoaded,
  showApiKeyStatus,
  refreshEmbeddingModelUI,
};

if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    setTimeout(() => {
      initApiKeys();

      logApiKeys("API keys management system initialized");
    }, 100);
  });

  if (typeof window !== "undefined" && config.services) {
    initApiKeys();
  }
}
