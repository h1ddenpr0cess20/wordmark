# Tool Calling

Overview

- Toggle: Settings → Tools → “Enable Tool Calling” (mirrors `config.enableFunctionCalling`).
- Catalogue: the tool system lives under `src/ts/services/api/` — `toolManager.ts` (facade) plus the `tools/` sub-modules described below. It exposes the tool list, handlers, and MCP helpers consumed by the Responses client.
- UI: Settings → Tools renders toggles from the catalogue, persists preferences, and disables MCP entries when their servers are unreachable.

Module Layout

The former 600-line `toolManager.ts` god-object is split by responsibility; `toolManager.ts` is now a thin facade that re-exports the sub-modules, so importers keep a single entry point:

- `tools/catalog.ts` — the mutable tool registry. Owns `TOOL_CATALOG` (rich entries) and `TOOL_DEFINITIONS` (provider-facing definitions, kept in lockstep order), the `userMcpToolCount` boundary, and the typed splice mutators. It also loads persisted MCP servers and seeds the static tools at module load.
- `tools/preferences.ts` — per-tool enable/disable map, persisted to `localStorage` (`wordmark_tool_preferences`); `isToolEnabled` / `setToolEnabled` / `setAllToolsEnabled`.
- `tools/mcp.ts` — MCP server `registerMcpServer` / `unregisterMcpServer` plus the availability status cache and refresh (`refreshMcpAvailability`).
- `tools/mcpProbe.ts` — the network reachability probing behind that cache (`pingMcpServer`, fetch/timeout, local-network detection); `tools/mcp.ts` re-exports `isLocalNetworkUrl`.
- `tools/mcpClient.ts` — a minimal MCP client for the Streamable HTTP transport (`initialize` handshake, session id, `tools/list` with pagination, `tools/call`; JSON or event-stream replies).
- `tools/mcpBridge.ts` — for providers that cannot run MCP (llama.cpp): caches each server's tool list, turns tools into function definitions, and runs the model's calls with approval.
- `staticTools.ts` — the pure `STATIC_TOOLS` data (the built-in/function tool definitions).
- `toolManager.ts` — request-time tool filtering (`getEnabledToolDefinitions`), the UI catalog view (`getToolCatalog`), and re-exports of the above.

Provider-specific tool behavior (which provider runs tools server-side, which accepts client-side tools, local-vs-cloud) is resolved through the capability predicates in `src/ts/services/providers.ts` rather than scattered `serviceKey === …` checks.

Execution Flow (Responses API)

1. `requestClient.runTurn()` (see `src/ts/services/api/requestClient.ts`) collects the conversation, enabled tools from `toolManager.getEnabledToolDefinitions(serviceKey, modelName)`, and the active service/model.
2. The client issues a streaming or non-streaming `POST {baseUrl}/responses` request with `tools` array populated from the enabled subset.
3. As the response arrives, `collectFunctionCalls()` (in `messageUtils.ts`) extracts any tool calls from the output.
4. For tools with local handlers (like weather), the handler executes and the result is appended to the conversation as `function_call_output` or `tool_result` (format depends on service).
5. Server-managed tools (web_search, code_interpreter, image_generation) execute on the provider side; their outputs are extracted by specialized streaming handlers.
6. The client automatically retries with the extended conversation (including tool outputs) until no more tool calls are needed.
7. MCP tools are excluded if the server is offline (checked via `refreshMcpAvailability()`) or if using a cloud service with a local MCP server.
8. For llama.cpp, `runTurn` first calls `prepareMcpTools()`, which lists each enabled server's tools (`tools/mcpBridge.ts`, using the Streamable HTTP client in `tools/mcpClient.ts`). `getEnabledToolDefinitions()` then offers them as `function` tools instead of an `mcp` tool, and a call the model makes is resolved by `getBridgedMcpHandler()` after the same approval prompt.

Built-in Tools

- `open_meteo_forecast` (type: `function`) — Public weather forecasts via Open-Meteo (no key required). Handler in `src/ts/services/weather.ts`.
- `web_search` (type: `builtin`) — Provider-managed web search (OpenAI, xAI). For xAI, also includes `x_search` for Twitter/X search.
- `code_interpreter` (type: `builtin`) — Python code execution in provider sandbox (OpenAI, xAI). Outputs extracted by `src/ts/services/streaming/codeInterpreter.ts` and rendered by `codeInterpreterRender.ts`.
- `image_generation` (type: `builtin`) — OpenAI image generation. Outputs processed by `src/ts/services/streaming/imageGeneration.ts`.
- `file_search` (type: `builtin`) — Vector store search across documents you have added to a store (OpenAI only). Rendered in reasoning timeline. Attaching a file to a message no longer goes through it: OpenAI and xAI both take the file directly as an `input_file` reference.
- MCP connectors (type: `mcp`) — User-supplied servers registered in Settings → Tools. The AI provider, not the browser, opens the MCP connection, so a server on your local network (localhost, private/link-local/CGNAT ranges, `.local`/`.internal` names, single-label hosts) only works with a local service; it is shown as unavailable for cloud providers. Labels must start with a letter and use only letters, digits, `_` and `-`; URLs must be `http(s)` without embedded credentials.
- MCP on providers that cannot run it — `llama-server` keeps only `function` tools and drops an `mcp` tool without telling the model, so for llama.cpp (`runsMcpInBrowser` in `providers.ts`) the browser is the MCP client: it lists the server's tools, offers them as `<label>__<tool>` functions (`strict: false`, since llama-server would otherwise default to `true` and compile each schema into a grammar), and forwards the model's calls with `tools/call`. Local servers work, but the server must allow CORS from the page. See [llama.cpp and Custom Endpoints](./llama-cpp-and-custom-endpoints.md#mcp-servers).
- MCP approvals — `require_approval` is `"always"` (the default) or `"never"`. With `"always"`, a response that ends on an `mcp_approval_request` does not end the turn: `requestClient.runTurn` asks the user through the app dialog (`api/mcpApprovals.ts`), then sends an `mcp_approval_response` for each request in the next request. Because requests are stateless, the MCP items from the previous response (`mcp_list_tools`, `mcp_call`, `mcp_approval_request`) are replayed with it; xAI, which runs MCP calls to completion server-side, is excluded from the replay.
- `activate_skill` / `read_skill_resource` (type: `function`) — Added automatically when one or more **skills** are enabled, so the model can load a skill's instructions and bundled resources on demand. See docs/skills.md.
- `queue_followup` (type: `function`) — Lets the model schedule its own next turns while an autonomous run is in progress. Offered only while Settings → Agent is on; the entry carries an `isAvailable` predicate, so with the feature off it is filtered out of the request, the settings list, and the developer message's tool blurb alike. Steps repeating something the run has already queued or already sent are refused and named back in the result, so a model that re-lists its plan each turn does not spend the budget redoing finished work. Handler in `src/ts/services/agent/agentTools.ts`. See docs/autonomous-work.md.

Credentials

- Built-in tools above do not require additional keys beyond the provider API key configured under Settings → API Keys.
- MCP servers manage their own authentication (credentials are handled on the MCP side, not in the Wordmark UI).

Adding Tools

- Extend the `STATIC_TOOLS` list in `src/ts/services/api/staticTools.ts` with metadata (`key`, `type`, `displayName`, `description`, and the Responses definition).
- For local functions, add an entry to `TOOL_HANDLERS` in `toolManager.ts` (see `src/ts/services/weather.ts` for an example) and keep results serialisable. A handler that needs modules the request client already imports should register into the shared `toolImplementations` registry instead (see `src/ts/services/agent/agentTools.ts`), which the client checks as a fallback — `TOOL_HANDLERS` lives in `toolManager.ts` and importing back into it from a service closes a cycle.
- To gate a tool behind a feature switch, give its catalog entry an `isAvailable` predicate. It is evaluated wherever availability is resolved, so the tool disappears from the request, the settings list, and the tool blurb together rather than lingering as a toggle that does nothing.
- For MCP servers, use the Settings → Tools form or call `registerMcpServer` (from `tools/mcp.ts`, re-exported by `toolManager.ts`) so the UI surfaces a toggle and auto-disables it if the server is unreachable.
- To change what a provider supports (e.g. a new provider's reasoning/server-tool quirks), edit the capability predicates in `src/ts/services/providers.ts`.
