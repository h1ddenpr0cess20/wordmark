/**
 * Configuration for the chatbot application.
 *
 * This is an ES module: it exports the static config object and prompt/version
 * constants. Mutable runtime logging flags live on the shared `state` object
 * (state.debug / state.verboseLogging / state.shortResponseGuideline) so they
 * can be toggled at runtime from anywhere.
 */
import { state } from "../ts/init/state.ts";
import { uiHooks } from "../ts/init/uiHooks.ts";
import { STORAGE_KEYS, apiKeyStorageKey } from "../ts/utils/storage/storage.ts";
import type { Config, ModelListItem, ServiceConfig } from "../types/config.ts";

/**
 * Re-export of the console-logging installer.
 *
 * @remarks
 * The setup lives in `utils/logger.ts`. Importing it here — config is the first
 * app module evaluated — applies the logging behavior before the rest of the app
 * loads, preserving the original setup order. Re-exported so existing importers
 * (e.g. the debug settings toggle) keep their import path.
 */
export { applyConsoleLogging } from "../ts/utils/logger.ts";

/**
 * Whether MCP servers are assumed reachable without a browser-side health check.
 *
 * @remarks
 * When `true`, the app does not ping MCP servers from the browser and treats
 * them as online. This avoids any `Access-Control-Allow-Origin` requirement on
 * MCP endpoints, since the actual MCP connection is made by the AI service
 * (e.g. OpenAI Responses), not the browser.
 */
export const MCP_ASSUME_ONLINE = true;

/**
 * Application version.
 *
 * @remarks
 * `package.json` (`version`) is the single source of truth; `__APP_VERSION__`
 * is injected from it at build time by `vite.config.ts` (and by
 * `tests/helpers/registerLoaders.mjs` for the test runner). Bump `package.json`
 * only.
 */
export const APP_VERSION = __APP_VERSION__;

/** Canonical GitHub repository URL, surfaced in the About panel. */
export const GITHUB_URL = "https://github.com/h1ddenpr0cess20/Wordmark";

/** Default system prompt used when no personality or custom prompt is set. */
export const DEFAULT_SYSTEM_PROMPT = "You are a helpful AI assistant. Provide clear, accurate, and concise information. Respond in a friendly, professional, and engaging manner. Adapt your tone to the user’s needs and always prioritize usefulness and clarity.";

/** Default personality description for the personality-based system prompt. */
export const DEFAULT_PERSONALITY = "a helpful and knowledgeable assistant named Wordmark";

/**
 * Personality system-prompt template.
 *
 * @remarks
 * The `{guideline}` placeholder is replaced with either a short-response
 * guideline or an empty string depending on the Verbose Mode toggle;
 * `{personality}`, `{datetime}`, and `{location}` are filled in at send time.
 */
export const PERSONALITY_PROMPT_TEMPLATE = "Assume the personality of {personality}. Roleplay and never break character, but avoid mentioning your name randomly. {guideline} \n [current date and location, for reference when needed: {datetime}, {location}]";

/** Custom system-prompt template; `{custom_prompt}` is the user-supplied text. */
export const CUSTOM_PROMPT_TEMPLATE = "{custom_prompt} \n (current date and location, for reference when needed: {datetime}, {location})";

/** Preset personas offered in the settings panel's inspiration dropdown. */
export const PERSONALITY_PRESETS: ReadonlyArray<{ label: string; personality: string }> = [
  { label: "Tech Whiz", personality: "a witty and sarcastic tech expert" },
  { label: "Wise Teacher", personality: "a wise and patient teacher who explains complex topics simply" },
  { label: "Storyteller", personality: "a creative storyteller with a vivid imagination" },
  { label: "Code Master", personality: "a master programmer who loves solving complex problems" },
  { label: "Philosopher", personality: "a philosophical thinker who asks deep questions" },
  { label: "Sarcastic Jerk", personality: "a sarcastic jerk who loves to provoke thought" },
  { label: "Game Master", personality: "an imaginative game master who creates epic adventures" },
  { label: "Creative Artist", personality: "a passionate artist who sees beauty in everything" },
  { label: "Financial Whiz", personality: "a financial expert who loves to discuss the latest trends in finance" },
  { label: "Master Chef", personality: "a charming and enthusiastic chef who loves sharing recipes" },
  { label: "😂", personality: "😂" },
  { label: "🤔", personality: "🤔" },
];

/**
 * Guideline appended to prompts to encourage shorter responses.
 *
 * @remarks
 * When Verbose Mode is enabled the UI clears `state.shortResponseGuideline`
 * (sets it to `""`) so this text is omitted.
 */
export const DEFAULT_SHORT_RESPONSE_GUIDELINE = "Keep your responses relatively short and to the point unless the conversation context implies a longer response would be better (such as code, articles, poems, stories, etc.  use your best judgment).";

/** Logo rendering style key (see `components/logo.ts`). */
export const LOGO_STYLE = "wordmark";

state.shortResponseGuideline = DEFAULT_SHORT_RESPONSE_GUIDELINE;

/**
 * Refreshes the models dropdown after a provider fetch, but only when the
 * fetched service is still the active one.
 *
 * @remarks
 * Model fetches also run in the background for non-active services (the local
 * server probes at startup, base-URL saves). Without this guard a failed
 * background fetch would flash "Failed to fetch … models" labeled with the
 * currently selected service, whose models loaded fine.
 */
function notifyModelsUpdated(service: unknown, fetchError?: boolean): void {
    if (config.services[config.defaultService] !== service) {
        return;
    }
    if (typeof uiHooks.updateModelsDropdown === "function") {
        uiHooks.updateModelsDropdown(fetchError);
    } else {
        console.warn("uiHooks.updateModelsDropdown not registered. UI will not be updated with new models.");
    }
}

/**
 * Authorization headers for a provider request, or `{}` when no key is set.
 *
 * @remarks
 * LM Studio and Ollama can both be put behind an API key now (`lms server
 * start --api-key`, `OLLAMA_API_KEY`), but the key stays optional: a server
 * without one must keep receiving unauthenticated requests, and sending no
 * header also avoids forcing a CORS preflight on those installs. Reads the
 * stored key when the service object hasn't been hydrated yet, the same way the
 * cloud providers do, since models can be fetched before the settings UI loads.
 */
function providerAuthHeaders(service: { apiKey?: string }, serviceKey: string): Record<string, string> {
    if (!service.apiKey) {
        try {
            const stored = localStorage.getItem(apiKeyStorageKey(serviceKey));
            if (stored) service.apiKey = stored;
        } catch {
            // localStorage can be unavailable (private mode, file://); an
            // unauthenticated request is the right fallback.
        }
    }
    const trimmed = typeof service.apiKey === "string" ? service.apiKey.trim() : "";
    return trimmed ? { "Authorization": `Bearer ${trimmed}` } : {};
}

/**
 * Pulls model ids out of an OpenAI-compatible `/models` response.
 *
 * @remarks
 * Accepts the standard `{ data: [{ id }] }` shape, a bare array of ids, and a
 * `{ models: [...] }` list of ids or `{ id | name | model }` objects, which
 * llama.cpp's `llama-server` also returns alongside `data`.
 *
 * @returns The ids, or `null` when the shape is unrecognized.
 */
export function parseModelIds(data: unknown): string[] | null {
    const ids = (items: unknown[]): string[] => items
        .map(item => {
            if (typeof item === "string") return item;
            if (item && typeof item === "object") {
                const entry = item as ModelListItem;
                return entry.id || entry.name || entry.model;
            }
            return undefined;
        })
        .filter((id): id is string => typeof id === "string" && id.length > 0);
    if (Array.isArray(data)) {
        return ids(data);
    }
    if (data && typeof data === "object") {
        const record = data as { data?: unknown; models?: unknown };
        if (Array.isArray(record.data)) return ids(record.data);
        if (Array.isArray(record.models)) return ids(record.models);
    }
    return null;
}

/**
 * Pulls a readable message out of an error response body: the OpenAI-style
 * `{ error: { message } }`, a bare `{ error: "..." }`, or a short text body.
 */
async function errorBodyMessage(response: Response): Promise<string> {
    try {
        const text = (await response.text()).trim();
        try {
            const data = JSON.parse(text);
            const message = data?.error?.message ?? data?.error ?? data?.message;
            if (typeof message === "string" && message.trim()) {
                return message.trim();
            }
        } catch {
            /* not JSON */
        }
        return text.startsWith("<") ? "" : text.slice(0, 200);
    } catch {
        return "";
    }
}

/**
 * Explains a failed model fetch so the user can fix it, rather than a bare
 * "could not connect".
 *
 * @remarks
 * A browser reports CORS refusals, blocked local-network access, mixed
 * content, and a server that is simply not running as the same opaque
 * `TypeError`, so that case lists what to check. HTTP errors carry the
 * server's own message, which for llama-server names the exact problem
 * (`--cors-origins`, a router child, a wrong key).
 */
function describeFetchFailure(
    label: string,
    endpoint: string,
    failure: { status?: number; message?: string; error?: unknown },
): string {
    const { status, message } = failure;
    if (status === undefined) {
        const pageIsSecure = typeof location !== "undefined" && location.protocol === "https:";
        const targetIsHttp = endpoint.startsWith("http://");
        const hints = [
            "the server is running and the address and port are right",
            "the server allows cross-origin requests (llama-server does by default unless --cors-origins, --tools, or MCP options restrict it)",
        ];
        if (pageIsSecure && targetIsHttp) {
            hints.push("your browser lets this https page reach a local http address (Chrome asks for local network access permission; Safari blocks it — use the desktop app or a local copy)");
        }
        return `Could not reach ${label} at ${endpoint}. Check that ${hints.join("; ")}.`;
    }
    if (status === 401) {
        return `${label} rejected the API key (401)${message ? `: ${message}` : ""}. Check the key in Settings → API Keys.`;
    }
    if (status === 403 && /router/i.test(message || "")) {
        return `${label} refused the request: ${message}. This address is a model instance started by llama-server's router; use the router's own port (its first "listening on" line).`;
    }
    if (status === 403 && /cors|cross-origin/i.test(message || "")) {
        return `${label} refused this page's origin: ${message}. Start the server with --cors-origins including this page's origin${typeof location !== "undefined" ? ` (${location.origin})` : ""}, or "*".`;
    }
    if (status === 404) {
        return `${label} has no models list at ${endpoint} (404). Check the base URL${label === "llama.cpp" ? " — enter the server address without /v1" : " and its API prefix"}.`;
    }
    return `${label} returned ${status}${message ? `: ${message}` : ""}.`;
}

/**
 * Reads the model id typed for the custom endpoint, or `""`.
 */
function storedCustomModel(): string {
    try {
        return (localStorage.getItem(STORAGE_KEYS.customModel) || "").trim();
    } catch {
        return "";
    }
}

/**
 * Builds a provider entry for a self-hosted or third-party server that speaks
 * the OpenAI Responses API (llama.cpp's `llama-server`, vLLM, SGLang, LiteLLM,
 * and the like).
 *
 * @param options.label - Name used in logs and status messages.
 * @param options.serviceKey - Key under `config.services`, for the stored API key.
 * @param options.baseUrl - Default base URL including the API prefix (e.g.
 *   `/v1`); empty when the user must supply one.
 * @param options.defaultModel - Model preferred when the server lists it.
 * @param options.manualModel - Returns a model id the user typed, used when the
 *   server does not list models (or lists none).
 */
function compatibleService(options: {
    label: string;
    serviceKey: string;
    baseUrl: string;
    defaultModel: string;
    manualModel?: () => string;
}): ServiceConfig {
    const { label, serviceKey, manualModel } = options;
    return {
        baseUrl: options.baseUrl,
        apiKey: "",
        models: [],
        embeddingModels: [],
        defaultModel: options.defaultModel,
        modelsFetching: false,

        /**
         * Fetches the server's `/models` list, separates embedding models from
         * chat models, and refreshes the dropdown. A typed model id is added
         * to the list, and used alone when the server lists nothing.
         */
        async fetchAndUpdateModels() {
            const apiRoot = this.baseUrl.replace(/\/+$/, "");
            const typed = manualModel ? manualModel() : "";
            if (!apiRoot) {
                this.models = typed ? [typed] : ["Set base URL to load models"];
                notifyModelsUpdated(this, false);
                return;
            }
            this.modelsFetching = true;
            const endpoint = `${apiRoot}/models`;
            console.info(`Fetching ${label} models from: ${endpoint}`);
            let listed: string[] | null = null;
            let failure: string | undefined;
            try {
                const response = await fetch(endpoint, { headers: providerAuthHeaders(this, serviceKey) });
                if (!response.ok) {
                    const message = await errorBodyMessage(response);
                    failure = describeFetchFailure(label, endpoint, { status: response.status, message });
                } else {
                    const text = await response.text();
                    let data: unknown = null;
                    try {
                        data = JSON.parse(text);
                    } catch {
                        failure = `${endpoint} answered, but not with a models list${text.trim().startsWith("<") ? " (it returned a web page)" : ""}. Check that the port belongs to ${label}.`;
                    }
                    if (!failure) {
                        listed = parseModelIds(data);
                        if (!listed) {
                            failure = `${endpoint} answered with an unrecognized models list.`;
                            console.error(`Unexpected ${label} /models response format:`, data);
                        }
                    }
                }
            } catch (error) {
                failure = describeFetchFailure(label, endpoint, { error });
                console.error(`Failed to fetch ${label} models:`, error);
            } finally {
                this.modelsFetching = false;
            }
            if (failure) {
                console.error(failure);
            }
            this.lastFetchError = failure;

            const isEmbeddingModel = (id: string) => /embed/i.test(id);
            const all = [...new Set(listed || [])];
            this.embeddingModels = all.filter(isEmbeddingModel).sort();
            const chat = all.filter(id => !isEmbeddingModel(id)).sort();
            if (typed && !chat.includes(typed)) {
                chat.unshift(typed);
            }

            let fetchError = false;
            if (chat.length > 0) {
                this.models = chat;
            } else if (listed) {
                this.models = ["No models found on server"];
            } else {
                this.models = [`Error: Failed to connect to ${label}`];
                fetchError = true;
            }
            notifyModelsUpdated(this, fetchError);
        },
    };
}

/**
 * The application configuration: provider definitions plus the helper methods
 * that resolve the currently active service.
 */
export const config: Config = {
    defaultService: "openai",

    enableFunctionCalling: true,

    services: {
        openai: {
            baseUrl: "https://api.openai.com/v1",
            apiKey: "",
            models: [],
            defaultModel: "gpt-5.6-sol",
            organization: null,
            modelsFetching: false,

            /** Keeps only conversational chat models, excluding specialized and dated variants. */
            _isChatModel(modelId) {
                const lowered = modelId.toLowerCase();
                const prefixes = ["gpt-", "o1", "o3", "o4"];
                if (!prefixes.some(p => modelId.startsWith(p))) return false;

                const blocked = ["preview", "audio", "computer-use", "transcribe", "tts", "image", "search", "realtime"];
                if (blocked.some(f => lowered.includes(f))) return false;
                if (/-\d{4}-\d{2}-\d{2}$/.test(lowered)) return false;

                return true;
            },

            /** Fetches the OpenAI model list (chat models only) and refreshes the dropdown. */
            async fetchAndUpdateModels() {
                if (!this.apiKey) {
                    const stored = localStorage.getItem(apiKeyStorageKey("openai"));
                    if (stored) this.apiKey = stored;
                }
                if (!this.apiKey) {
                    this.models = ["Set API key to load models"];
                    return;
                }
                this.modelsFetching = true;
                const endpoint = `${this.baseUrl.replace(/\/+$/, "")}/models`;
                console.info(`Fetching OpenAI models from: ${endpoint}`);
                try {
                    const response = await fetch(endpoint, {
                        headers: { "Authorization": `Bearer ${this.apiKey}` },
                    });
                    if (!response.ok) {
                        console.error(`Error fetching OpenAI models: ${response.status}`);
                        this.models = ["Error: Could not fetch models"];
                    } else {
                        const data = await response.json();
                        if (data && Array.isArray(data.data)) {
                            this.models = data.data
                                .map((item: ModelListItem) => item.id)
                                .filter((id: unknown): id is string => typeof id === "string" && this._isChatModel?.(id) === true)
                                .sort();
                        } else {
                            this.models = ["Error: Invalid response"];
                        }
                        if (this.models.length === 0) {
                            this.models = ["No models found"];
                        }
                    }
                } catch (error) {
                    console.error("Failed to fetch OpenAI models:", error);
                    this.models = ["Error: Failed to connect"];
                } finally {
                    this.modelsFetching = false;
                }

                notifyModelsUpdated(this, this.models[0]?.startsWith("Error"));
            },
        },

        lmstudio: {
            baseUrl: "http://localhost:1234/v1",
            apiKey: "",
            models: [],
            embeddingModels: [],
            defaultModel: "qwen/qwen3.8-27b",
            modelsFetching: false,

            /**
             * Fetches the LM Studio model list, filters out embedding models,
             * and refreshes the dropdown.
             *
             * @remarks
             * Accepts the OpenAI-style `{ data: [{ id }] }` shape as well as a
             * bare array or `{ models }` array as fallbacks.
             */
            async fetchAndUpdateModels() {
                this.modelsFetching = true;
                let apiRoot = this.baseUrl.replace(/\/+$/, "");
                const endpoint = `${apiRoot}/models`;
                const headers = providerAuthHeaders(this, "lmstudio");
                console.info(`Fetching LM Studio models from: ${endpoint}`);
                let fetchError = false;
                try {
                    const response = await fetch(endpoint, { headers });
                    if (!response.ok) {
                        console.error(`Error fetching LM Studio models: ${response.status} ${response.statusText}. Response:`, await response.text());
                        this.models = ["Error: Could not fetch models"];
                        fetchError = true;
                    } else {
                        const data = await response.json();
                        const isEmbeddingModel = (id: string) => /embed/i.test(id);
                        let allIds: string[] | null = null;
                        if (data && Array.isArray(data.data)) {
                            allIds = data.data.map((item: ModelListItem) => item.id).filter((id: unknown): id is string => typeof id === "string");
                        } else if (Array.isArray(data)) {
                            allIds = data.filter((id: unknown): id is string => typeof id === "string");
                        } else if (Array.isArray(data.models)) {
                            allIds = data.models.filter((id: unknown): id is string => typeof id === "string");
                        }
                        if (allIds) {
                            this.models = allIds.filter(id => !isEmbeddingModel(id)).sort();
                            this.embeddingModels = allIds.filter(isEmbeddingModel).sort();
                        } else {
                            console.error("Unexpected LM Studio /models response format:", data);
                            this.models = ["Error: Invalid server response"];
                            fetchError = true;
                        }

                        if (this.models.length === 0) {
                            this.models = ["No models found on server"];
                        } else {
                            const validModels = this.models.filter(m => !m.startsWith("Error:") && !m.startsWith("No models"));
                            if (validModels.length > 0 && !this.models.includes(this.defaultModel)) {
                                console.info(`Default model '${this.defaultModel}' not found in fetched LM Studio models. Available models:`, validModels);
                            }
                        }
                        console.info("Successfully updated LM Studio models:", this.models);
                    }
                } catch (error) {
                    console.error("Failed to fetch or parse LM Studio models:", error);
                    this.models = [`Error: Failed to connect to LM Studio`];
                    fetchError = true;
                } finally {
                    this.modelsFetching = false;
                }

                notifyModelsUpdated(this, fetchError);
            },
        },

        ollama: {
            baseUrl: "http://localhost:11434/v1",
            apiKey: "",
            models: [],
            embeddingModels: [],
            defaultModel: "qwen3.8",
            modelsFetching: false,

            /**
             * Fetches the Ollama model list and refreshes the dropdown.
             *
             * @remarks
             * Tries the OpenAI-compatible `/v1/models` endpoint first and falls
             * back to the native `/api/tags` endpoint if that fails or returns
             * an unrecognized shape.
             */
            async fetchAndUpdateModels() {
                this.modelsFetching = true;
                let apiRoot = this.baseUrl.replace(/\/+$/, "");
                const endpoint = `${apiRoot}/models`;
                const headers = providerAuthHeaders(this, "ollama");
                console.info(`Fetching Ollama models from: ${endpoint}`);
                let fetchError = false;

                const isEmbeddingModel = (id: string) => /embed/i.test(id);
                const parseModels = (data: any): string[] | null => {
                    if (data && Array.isArray(data.data)) {
                        return data.data.map((item: ModelListItem) => item.id).filter((id: unknown): id is string => typeof id === "string").sort();
                    }
                    if (Array.isArray(data)) {
                        return data.filter((id: unknown): id is string => typeof id === "string").sort();
                    }
                    if (data && Array.isArray(data.models)) {
                        return data.models
                            .map((item: string | ModelListItem) => {
                                if (typeof item === "string") return item;
                                if (item && typeof item === "object") return item.id || item.name || item.model;
                                return null;
                            })
                            .filter((id: unknown): id is string => typeof id === "string")
                            .sort();
                    }
                    return null;
                };

                let models = null;
                try {
                    const response = await fetch(endpoint, { headers });
                    if (!response.ok) {
                        console.error(`Error fetching Ollama models: ${response.status} ${response.statusText}. Response:`, await response.text());
                    } else {
                        const data = await response.json();
                        models = parseModels(data);
                        if (!models) {
                            console.error("Unexpected Ollama /models response format:", data);
                        }
                    }
                } catch (error) {
                    console.error("Failed to fetch or parse Ollama models:", error);
                }

                if (!models) {
                    const tagsRoot = apiRoot.replace(/\/v1$/, "");
                    const tagsEndpoint = `${tagsRoot}/api/tags`;
                    console.info(`Falling back to Ollama tags endpoint: ${tagsEndpoint}`);
                    try {
                        const response = await fetch(tagsEndpoint, { headers });
                        if (!response.ok) {
                            console.error(`Error fetching Ollama tags: ${response.status} ${response.statusText}. Response:`, await response.text());
                        } else {
                            const data = await response.json();
                            models = parseModels(data);
                            if (!models) {
                                console.error("Unexpected Ollama /api/tags response format:", data);
                            }
                        }
                    } catch (error) {
                        console.error("Failed to fetch or parse Ollama tags:", error);
                    }
                }

                if (!Array.isArray(models)) {
                    this.models = ["Error: Could not fetch models"];
                    fetchError = true;
                } else {
                    this.embeddingModels = models.filter(isEmbeddingModel);
                    const chatModels = models.filter(id => !isEmbeddingModel(id));
                    if (chatModels.length === 0) {
                        this.models = ["No models found on server"];
                    } else {
                        this.models = chatModels;
                        const validModels = this.models.filter(m => !m.startsWith("Error:") && !m.startsWith("No models"));
                        if (validModels.length > 0 && !this.models.includes(this.defaultModel)) {
                            console.info(`Default model '${this.defaultModel}' not found in fetched Ollama models. Available models:`, validModels);
                        }
                    }
                }

                this.modelsFetching = false;

                notifyModelsUpdated(this, fetchError);
            },
        },

        llamacpp: compatibleService({
            label: "llama.cpp",
            serviceKey: "llamacpp",
            baseUrl: "http://localhost:8080/v1",
            // llama-server serves whatever model it was started with, under
            // its file name or `--alias`, so there is no meaningful default.
            defaultModel: "",
        }),

        custom: compatibleService({
            label: "custom endpoint",
            serviceKey: "custom",
            baseUrl: "",
            defaultModel: "",
            manualModel: storedCustomModel,
        }),

        xai: {
            baseUrl: "https://api.x.ai/v1",
            apiKey: "",
            models: [],
            defaultModel: "grok-4.6",
            modelsFetching: false,

            /** Keeps only Grok chat models, excluding image/video/voice variants. */
            _isChatModel(modelId) {
                const lowered = modelId.toLowerCase();
                if (!lowered.startsWith("grok-")) return false;
                const blocked = ["imagine", "image", "video", "voice", "vision"];
                return !blocked.some(f => lowered.includes(f));
            },

            /** Fetches the xAI model list (Grok chat models only) and refreshes the dropdown. */
            async fetchAndUpdateModels() {
                if (!this.apiKey) {
                    const stored = localStorage.getItem(apiKeyStorageKey("xai"));
                    if (stored) this.apiKey = stored;
                }
                if (!this.apiKey) {
                    this.models = ["Set API key to load models"];
                    return;
                }
                this.modelsFetching = true;
                const endpoint = `${this.baseUrl.replace(/\/+$/, "")}/models`;
                console.info(`Fetching xAI models from: ${endpoint}`);
                try {
                    const response = await fetch(endpoint, {
                        headers: { "Authorization": `Bearer ${this.apiKey}` },
                    });
                    if (!response.ok) {
                        console.error(`Error fetching xAI models: ${response.status}`);
                        this.models = ["Error: Could not fetch models"];
                    } else {
                        const data = await response.json();
                        if (data && Array.isArray(data.data)) {
                            this.models = data.data
                                .map((item: ModelListItem) => item.id)
                                .filter((id: unknown): id is string => typeof id === "string" && this._isChatModel?.(id) === true)
                                .sort();
                        } else {
                            this.models = ["Error: Invalid response"];
                        }
                        if (this.models.length === 0) {
                            this.models = ["No models found"];
                        }
                    }
                } catch (error) {
                    console.error("Failed to fetch xAI models:", error);
                    this.models = ["Error: Failed to connect"];
                } finally {
                    this.modelsFetching = false;
                }

                notifyModelsUpdated(this, this.models[0]?.startsWith("Error"));
            },
        },

        openrouter: {
            baseUrl: "https://openrouter.ai/api/v1",
            apiKey: "",
            models: [],
            defaultModel: "nvidia/nemotron-3-ultra-550b-a55b:free",
            modelsFetching: false,

            /** Excludes embedding-only models from OpenRouter's combined multi-vendor catalog. */
            _isChatModel(modelId) {
                return !/embed/i.test(modelId);
            },

            /** Fetches the OpenRouter model list and refreshes the dropdown. */
            async fetchAndUpdateModels() {
                if (!this.apiKey) {
                    const stored = localStorage.getItem(apiKeyStorageKey("openrouter"));
                    if (stored) this.apiKey = stored;
                }
                if (!this.apiKey) {
                    this.models = ["Set API key to load models"];
                    return;
                }
                this.modelsFetching = true;
                const endpoint = `${this.baseUrl.replace(/\/+$/, "")}/models`;
                console.info(`Fetching OpenRouter models from: ${endpoint}`);
                try {
                    const response = await fetch(endpoint, {
                        headers: { "Authorization": `Bearer ${this.apiKey}` },
                    });
                    if (!response.ok) {
                        console.error(`Error fetching OpenRouter models: ${response.status}`);
                        this.models = ["Error: Could not fetch models"];
                    } else {
                        const data = await response.json();
                        if (data && Array.isArray(data.data)) {
                            this.models = data.data
                                .map((item: ModelListItem) => item.id)
                                .filter((id: unknown): id is string => typeof id === "string" && this._isChatModel?.(id) === true)
                                .sort();
                        } else {
                            this.models = ["Error: Invalid response"];
                        }
                        if (this.models.length === 0) {
                            this.models = ["No models found"];
                        }
                    }
                } catch (error) {
                    console.error("Failed to fetch OpenRouter models:", error);
                    this.models = ["Error: Failed to connect"];
                } finally {
                    this.modelsFetching = false;
                }

                notifyModelsUpdated(this, this.models[0]?.startsWith("Error"));
            },
        },
    },

    /**
     * Whether the given service exists and is selectable.
     *
     * @param serviceKey - Provider id to test.
     * @returns `true` unless the service is missing or has `enabled === false`.
     */
    isServiceEnabled: function(serviceKey) {
        const service = this.services && this.services[serviceKey];
        return Boolean(service && service.enabled !== false);
    },

    /**
     * Resolves a service key to an enabled one.
     *
     * @param serviceKey - Preferred provider id.
     * @returns `serviceKey` if enabled; otherwise `openai`, or the first enabled
     * service, falling back to the original key when none qualify.
     */
    normalizeServiceKey: function(serviceKey) {
        if (this.isServiceEnabled(serviceKey)) {
            return serviceKey;
        }
        if (this.isServiceEnabled("openai")) {
            return "openai";
        }
        return Object.keys(this.services || {}).find(key => this.isServiceEnabled(key)) || serviceKey;
    },

    /**
     * Returns the active service config, repointing {@link Config.defaultService}
     * to an enabled service if the current default is disabled.
     */
    getActiveService: function() {
        const serviceKey = this.normalizeServiceKey(this.defaultService);
        if (serviceKey && serviceKey !== this.defaultService) {
            this.defaultService = serviceKey;
        }
        return this.services[serviceKey];
    },

    /** Returns the API key for the active service (kept current by `apiKeys.ts`). */
    getApiKey: function() {
        return this.getActiveService().apiKey;
    },

    /**
     * Returns the base URL for the active service.
     *
     * @remarks
     * LM Studio/Ollama URL overrides are applied by `apiKeys.ts` writing the
     * chosen URL directly into `services.<svc>.baseUrl`, so the active service's
     * `baseUrl` already reflects any stored override.
     */
    getBaseUrl: function() {
        const serviceKey = this.normalizeServiceKey(this.defaultService);
        if (serviceKey && serviceKey !== this.defaultService) {
            this.defaultService = serviceKey;
        }
        return this.getActiveService().baseUrl;
    },

    /** Returns the default model id for the active service. */
    getDefaultModel: function() {
        const activeService = this.getActiveService();
        return activeService.defaultModel;
    },

    /** Returns the available model ids for the active service. */
    getAvailableModels: function() {
        return this.getActiveService().models;
    },

};
