/**
 * Provider capability registry.
 *
 * Central source of truth for "what does each AI service support", replacing the
 * scattered `serviceKey === "xai" | "ollama" | "lmstudio" | "openai" | "openrouter"`
 * checks that were re-derived at ~20 call sites. Adding or changing a provider's
 * quirks now happens here instead of being hunted down across the codebase.
 *
 * These are pure predicates over the service key (the same keys used in
 * `config.services`). They intentionally do not import `config` so they stay
 * order-independent and trivially testable.
 *
 * NOTE: provider *display labels* are deliberately NOT centralized here — the
 * existing call sites use divergent label conventions (e.g. the local-model
 * fetch status renders `openai` raw, while client config renders `OpenAI`), so a
 * single label map would change user-visible strings. Capability predicates are
 * the safe, behavior-preserving abstraction.
 */

/**
 * Self-hosted / OpenAI-compatible services: the API key is optional, the base
 * URL is the user's, and only the core Responses API can be assumed (no Files
 * API, vector stores, or cloud-only `include` fields). The custom endpoint can
 * point anywhere, but it is treated the same way since nothing beyond that core
 * can be relied on.
 */
const LOCAL_SERVICES = new Set<string>(["lmstudio", "ollama", "llamacpp", "custom"]);

/**
 * Services that keep no Responses API state: `store` is sent as `false` and
 * `previous_response_id` is never used. OpenRouter rejects `store: true`;
 * llama.cpp's server is stateless, and a custom endpoint cannot be assumed to
 * store anything.
 */
const STATELESS_SERVICES = new Set<string>(["openrouter", "llamacpp", "custom"]);

/** Hosted services that require an API key. */
const CLOUD_SERVICES = new Set<string>(["openai", "xai", "openrouter"]);

/** True for self-hosted/compatible providers (LM Studio, Ollama, llama.cpp, custom): optional key, no cloud-only request fields. */
export function isLocalService(serviceKey: string | null | undefined): boolean {
  return serviceKey != null && LOCAL_SERVICES.has(serviceKey);
}

/** True for hosted providers (OpenAI, xAI): require an API key. */
export function isCloudService(serviceKey: string | null | undefined): boolean {
  return serviceKey != null && CLOUD_SERVICES.has(serviceKey);
}

/**
 * Whether the provider accepts the Responses-API `reasoning.effort` parameter.
 * xAI (Grok) rejects it; everything else accepts it (subject to model support,
 * which is a separate, model-level check).
 */
export function serviceSupportsReasoning(serviceKey: string | null | undefined): boolean {
  return serviceKey !== "xai";
}

/**
 * Whether the provider accepts the cloud-only `include` response fields.
 * Only hosted, non-xAI providers (i.e. OpenAI) do; local providers, xAI, and
 * OpenRouter (whose Responses API compatibility layer doesn't advertise
 * support for these fields) do not.
 */
export function supportsResponseIncludeFields(serviceKey: string | null | undefined): boolean {
  return serviceSupportsReasoning(serviceKey) && !isLocalService(serviceKey) && serviceKey !== "openrouter";
}

/**
 * Whether the provider supports server-side storage of Responses API state
 * (the `store` flag and `previous_response_id` chaining). OpenRouter's
 * Responses API rejects `store: true` outright (`invalid_value: expected
 * false`), llama.cpp keeps no state, and a custom endpoint may not either, so
 * those are sent `store: false` and never given a `previous_response_id` to
 * resolve. Every other provider stores by default.
 */
export function supportsResponseStorage(serviceKey: string | null | undefined): boolean {
  return !(serviceKey != null && STATELESS_SERVICES.has(serviceKey));
}

/**
 * Whether assistant turns in the request input must be labeled
 * `type: "message"`.
 *
 * @remarks
 * The Responses API lets an input message omit `type`, and OpenAI, xAI, and
 * the other providers accept `{ role: "assistant", content }` as sent.
 * llama.cpp's server classifies each input item by shape and recognizes an
 * assistant turn only with `type: "message"` — without it every request that
 * carries a previous reply fails with "Cannot determine type of 'item'". The
 * label is valid everywhere, so a custom endpoint (often built on the same
 * converters) gets it too.
 */
export function requiresTypedAssistantMessages(serviceKey: string | null | undefined): boolean {
  return serviceKey === "llamacpp" || serviceKey === "custom";
}

/**
 * Whether the provider runs certain tools (web_search / x_search /
 * code_interpreter) server-side rather than via client tool-call round-trips.
 * Currently xAI (Grok).
 */
export function usesServerManagedTools(serviceKey: string | null | undefined): boolean {
  return serviceKey === "xai";
}

/**
 * Whether the app, not the provider, connects to MCP servers.
 *
 * @remarks
 * OpenAI and xAI run a `type: "mcp"` tool themselves: they open the connection,
 * list the server's tools, and call them. llama.cpp cannot. Its Responses
 * converter turns every request into chat-completion messages and keeps only
 * `type: "function"` tools, so an `mcp` entry is dropped with a log line and the
 * model never learns the server exists. For these providers the app lists the
 * server's tools itself, offers them as ordinary function tools, and runs the
 * calls the model makes (see `api/tools/mcpBridge.ts`).
 */
export function runsMcpInBrowser(serviceKey: string | null | undefined): boolean {
  return serviceKey === "llamacpp";
}

/**
 * Role for the leading instruction message prepended to a request. xAI (Grok)
 * expects `system`. llama.cpp translates Responses requests into chat
 * completions rendered by the model's own chat template, and templates
 * reliably know `system` but not `developer`. The Responses API and other
 * providers use `developer`.
 */
export function instructionMessageRole(serviceKey: string | null | undefined): "system" | "developer" {
  return serviceKey === "xai" || serviceKey === "llamacpp" ? "system" : "developer";
}

/**
 * Whether the provider's text-to-speech endpoint accepts a voice-instructions
 * prompt. OpenAI's `gpt-4o-mini-tts` does; xAI (Grok) does not.
 */
export function ttsSupportsInstructions(serviceKey: string | null | undefined): boolean {
  return serviceKey !== "xai";
}

/**
 * Whether the provider attaches documents as direct `input_file` uploads rather
 * than through a vector store + file_search.
 *
 * @remarks
 * Both hosted Responses API providers ingest an uploaded file id straight from
 * the message content: xAI (Grok) has always worked this way, and OpenAI accepts
 * `input_file` parts for PDFs (text plus page images), documents, text/code, and
 * spreadsheets. Direct upload puts the whole file in context each turn, which is
 * what an attached file is expected to do; the vector store remains available
 * through the File Search tool for corpora too large to send whole.
 */
export function usesDirectFileUpload(serviceKey: string | null | undefined): boolean {
  return serviceKey === "xai" || serviceKey === "openai";
}

/**
 * The Files API `purpose` to upload a direct-input attachment under.
 *
 * @remarks
 * OpenAI scopes model-input files to `user_data` and reserves `assistants` for
 * vector-store ingestion; xAI accepts the historical `assistants` value.
 */
export function directUploadPurpose(serviceKey: string | null | undefined): string {
  return serviceKey === "openai" ? "user_data" : "assistants";
}

/**
 * Whether document attachments must be extracted to text in the browser because
 * the provider has no server-side file ingestion. Local servers (LM Studio,
 * Ollama) offer neither direct uploads nor vector stores; OpenRouter, as a
 * multi-vendor router, has no OpenAI-compatible Files/Vector Store API either.
 */
export function extractsDocumentsClientSide(serviceKey: string | null | undefined): boolean {
  return isLocalService(serviceKey) || serviceKey === "openrouter";
}

/**
 * Whether client-side extracted document text is indexed and retrieved through
 * the provider's `/embeddings` endpoint rather than injected directly.
 *
 * @remarks
 * Local servers (LM Studio, Ollama) expose an OpenAI-compatible `/embeddings`
 * endpoint the browser can reach, and their small context windows make
 * retrieval mandatory. OpenRouter's `/embeddings` endpoint is not usable from a
 * browser (the preflight is not answered with CORS headers), so its documents
 * are injected in full under a character budget instead — its models have the
 * context window to absorb them.
 */
export function usesEmbeddingRetrieval(serviceKey: string | null | undefined): boolean {
  return extractsDocumentsClientSide(serviceKey) && serviceKey !== "openrouter";
}
