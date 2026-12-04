/**
 * Exposes MCP servers to providers that cannot run MCP themselves.
 *
 * @remarks
 * A provider such as OpenAI is handed `{ type: "mcp", server_url }` and does
 * the rest. llama.cpp drops any tool that is not a plain function (see
 * `runsMcpInBrowser` in `providers.ts`), so for it the app does the work: it
 * lists each enabled server's tools with {@link ./mcpClient.ts}, offers them as
 * function tools, and when the model calls one, asks the user (per the server's
 * `require_approval`) and forwards the call to the server.
 *
 * Tool discovery is async but request building is not, so
 * {@link refreshBridgedMcpTools} fills a cache ahead of each request and
 * {@link getBridgedMcpToolDefinitions} reads it synchronously.
 */

import { logVerbose } from "../../../utils/logger.ts";
import { showNotification } from "../../../utils/notifications.ts";
import { TOOL_CATALOG } from "./catalog.ts";
import { getToolPreference } from "./preferences.ts";
import { getCachedMcpStatus } from "./mcp.ts";
import { callMcpTool, listMcpTools, resetMcpSession, type McpCallResult, type McpToolInfo } from "./mcpClient.ts";
import { askUserToApprove } from "../mcpApprovals.ts";
import type { ToolDefinition, ToolEntry } from "../../../../types/tools.ts";

/** How long a server's tool list is trusted before it is fetched again. */
const TOOL_LIST_TTL_MS = 5 * 60_000;

/** How soon a server that failed is tried again, so a dead one is not retried on every message. */
const FAILURE_RETRY_MS = 20_000;

/** Longest function name providers accept. */
const MAX_FUNCTION_NAME_LENGTH = 64;

/** Longest tool description forwarded; local models have little context to spare. */
const MAX_DESCRIPTION_LENGTH = 1000;

/** Longest tool result handed back to the model, in characters. */
export const MCP_RESULT_CHAR_LIMIT = 24_000;

interface BridgedTool {
  functionName: string;
  remoteName: string;
  definition: ToolDefinition;
}

interface BridgedServer {
  url: string;
  label: string;
  displayName: string;
  requireApproval: "always" | "never";
  tools: BridgedTool[];
  checkedAt: number;
  error: string | null;
}

/** Discovered servers, by catalog key (`mcp:<label>`). */
const servers = new Map<string, BridgedServer>();

/** Function name → the server and tool it stands for. */
const bindings = new Map<string, { serverKey: string; remoteName: string }>();

/** Servers whose current failure has already been shown, so it is shown once. */
const reported = new Map<string, string>();

let inFlight: Promise<void> | null = null;

/** Registered MCP servers as the catalog holds them. */
function mcpEntries(): ToolEntry[] {
  return TOOL_CATALOG.filter(tool => tool.type === "mcp" && tool.definition?.server_url);
}

/**
 * Turns `label` and `tool` into a function name providers accept: letters,
 * digits, `_` and `-`, at most 64 characters, and unique among bridged tools.
 */
function buildFunctionName(label: string, remoteName: string, taken: Set<string>): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "_");
  const base = clean(`${label}__${remoteName}`).slice(0, MAX_FUNCTION_NAME_LENGTH);
  let candidate = base;
  for (let n = 2; taken.has(candidate); n += 1) {
    const suffix = `_${n}`;
    candidate = `${base.slice(0, MAX_FUNCTION_NAME_LENGTH - suffix.length)}${suffix}`;
  }
  taken.add(candidate);
  return candidate;
}

/**
 * Makes a server's input schema acceptable as function `parameters`: an object
 * schema, without the `$schema` marker some chat-template grammars reject.
 */
function normalizeSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  const { $schema: _ignored, ...rest } = schema as Record<string, unknown>;
  const normalized: Record<string, unknown> = { ...rest, type: "object" };
  if (!normalized.properties || typeof normalized.properties !== "object") {
    normalized.properties = {};
  }
  return normalized;
}

function describeTool(info: McpToolInfo, displayName: string): string {
  const text = (info.description || "").trim() || `The "${info.name}" tool from the ${displayName} MCP server.`;
  return text.length > MAX_DESCRIPTION_LENGTH ? `${text.slice(0, MAX_DESCRIPTION_LENGTH)}…` : text;
}

/** Why a server could not be used, worded for the person who has to fix it. */
function explainFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(message)) {
    return "the browser could not reach it. Check that it is running, and that it allows cross-origin (CORS) requests from this page, including the Mcp-Session-Id and MCP-Protocol-Version headers";
  }
  return message;
}

/**
 * Lists the tools of every enabled, reachable MCP server whose list is missing
 * or stale, so the next request can offer them. Failures are recorded, shown
 * once, and never thrown: a broken server costs the model its tools, not the
 * whole turn.
 *
 * @param allowedKeys - When given, only these catalog keys are considered.
 */
export function refreshBridgedMcpTools(allowedKeys?: string[]): Promise<void> {
  if (inFlight) {
    return inFlight.then(() => refreshBridgedMcpTools(allowedKeys));
  }
  const allowed = Array.isArray(allowedKeys) ? new Set(allowedKeys) : null;
  const entries = mcpEntries();

  // Servers that have been removed take their tools with them.
  const live = new Set(entries.map(entry => entry.key));
  for (const key of [...servers.keys()]) {
    if (!live.has(key)) {
      forget(key);
    }
  }

  const work = Promise.all(entries.map(async entry => {
    if (allowed && !allowed.has(entry.key)) {
      return;
    }
    if (!getToolPreference(entry.key, entry.defaultEnabled !== false)) {
      return;
    }
    if (getCachedMcpStatus(entry.key) === false) {
      return;
    }
    const url = String(entry.definition.server_url);
    const known = servers.get(entry.key);
    if (known && known.url === url) {
      const ttl = known.error ? FAILURE_RETRY_MS : TOOL_LIST_TTL_MS;
      if (Date.now() - known.checkedAt < ttl) {
        return;
      }
    }
    await discover(entry, url);
  })).then(() => undefined).finally(() => {
    inFlight = null;
  });
  inFlight = work;
  return work;
}

/** Fetches one server's tool list into the cache. */
async function discover(entry: ToolEntry, url: string): Promise<void> {
  const label = String(entry.definition.server_label || entry.key.replace(/^mcp:/, ""));
  const requireApproval = entry.definition.require_approval === "never" ? "never" : "always";
  const previous = servers.get(entry.key);
  if (previous && previous.url !== url) {
    forget(entry.key);
  }
  try {
    const listed = await listMcpTools(url);
    const taken = new Set<string>();
    // Names already given to other servers' tools stay taken, so two servers
    // exposing the same tool name never share a function name.
    for (const [name, binding] of bindings) {
      if (binding.serverKey !== entry.key) {
        taken.add(name);
      }
    }
    dropBindings(entry.key);
    const tools: BridgedTool[] = listed.map(info => {
      const functionName = buildFunctionName(label, info.name, taken);
      bindings.set(functionName, { serverKey: entry.key, remoteName: info.name });
      return {
        functionName,
        remoteName: info.name,
        definition: {
          type: "function",
          name: functionName,
          description: describeTool(info, entry.displayName),
          parameters: normalizeSchema(info.inputSchema),
          // llama-server turns a missing `strict` into true, which compiles the
          // schema into a grammar; an arbitrary server's schema may not survive that.
          strict: false,
        },
      };
    });
    servers.set(entry.key, {
      url,
      label,
      displayName: entry.displayName,
      requireApproval,
      tools,
      checkedAt: Date.now(),
      error: null,
    });
    reported.delete(entry.key);
    logVerbose(`MCP server '${label}' offers ${tools.length} tool(s).`);
  } catch (error) {
    const reason = explainFailure(error);
    dropBindings(entry.key);
    servers.set(entry.key, {
      url,
      label,
      displayName: entry.displayName,
      requireApproval,
      tools: [],
      checkedAt: Date.now(),
      error: reason,
    });
    // A session that failed is not worth keeping.
    resetMcpSession(url);
    console.warn(`MCP server '${label}' could not be used:`, error);
    if (reported.get(entry.key) !== reason) {
      reported.set(entry.key, reason);
      showNotification(`MCP server "${entry.displayName}" is not available: ${reason}.`, "error", 12000);
    }
  }
}

function dropBindings(serverKey: string): void {
  for (const [name, binding] of [...bindings]) {
    if (binding.serverKey === serverKey) {
      bindings.delete(name);
    }
  }
}

function forget(serverKey: string): void {
  const server = servers.get(serverKey);
  if (server) {
    resetMcpSession(server.url);
  }
  servers.delete(serverKey);
  reported.delete(serverKey);
  dropBindings(serverKey);
}

/**
 * The function tools for one registered MCP server, from the last successful
 * discovery. Empty when the server has not been listed, failed, or has been
 * re-pointed at another URL since.
 */
export function getBridgedMcpToolDefinitions(serverKey: string): ToolDefinition[] {
  const server = servers.get(serverKey);
  if (!server || server.error) {
    return [];
  }
  const entry = mcpEntries().find(candidate => candidate.key === serverKey);
  if (!entry || entry.definition.server_url !== server.url) {
    return [];
  }
  return server.tools.map(tool => JSON.parse(JSON.stringify(tool.definition)) as ToolDefinition);
}

/** What a server's tool result looks like to a model that reads only text. */
export function formatMcpToolResult(result: McpCallResult): string {
  const parts: string[] = [];
  for (const block of Array.isArray(result.content) ? result.content : []) {
    if (!block || typeof block !== "object") {
      continue;
    }
    switch (block.type) {
    case "text":
      if (typeof block.text === "string") {
        parts.push(block.text);
      }
      break;
    case "image":
    case "audio":
      parts.push(`[${block.type} content (${block.mimeType || "unknown type"}) was not passed to the model]`);
      break;
    case "resource":
      parts.push(typeof block.resource?.text === "string"
        ? block.resource.text
        : `[resource ${block.resource?.uri || ""} was not passed to the model]`);
      break;
    case "resource_link":
      parts.push(`[link: ${block.name || block.uri || "resource"}${block.uri ? ` <${block.uri}>` : ""}]`);
      break;
    default:
      break;
    }
  }
  let text = parts.join("\n").trim();
  if (!text && result.structuredContent !== undefined) {
    text = JSON.stringify(result.structuredContent);
  }
  if (!text) {
    text = result.isError ? "The tool reported an error without details." : "The tool returned no output.";
  }
  if (text.length > MCP_RESULT_CHAR_LIMIT) {
    text = `${text.slice(0, MCP_RESULT_CHAR_LIMIT)}\n… [${text.length - MCP_RESULT_CHAR_LIMIT} more characters not shown]`;
  }
  return text;
}

/**
 * The handler for a function name the bridge handed out, or `undefined` when
 * the name is not one of its tools. The handler asks the user first unless the
 * server is set to `require_approval: "never"`, and resolves with the tool's
 * text, or `{ error }` when the call is refused or fails.
 */
export function getBridgedMcpHandler(functionName: string): ((args?: Record<string, unknown>) => Promise<unknown>) | undefined {
  const binding = bindings.get(functionName);
  if (!binding) {
    return undefined;
  }
  return async (args = {}) => {
    const server = servers.get(binding.serverKey);
    if (!server || server.error) {
      return { error: "This MCP server is no longer available." };
    }
    if (server.requireApproval !== "never") {
      let approved = false;
      try {
        approved = await askUserToApprove({
          id: "",
          serverLabel: server.label,
          name: binding.remoteName,
          arguments: JSON.stringify(args),
        });
      } catch (error) {
        console.warn("MCP approval prompt failed; denying the call:", error);
      }
      if (!approved) {
        return { error: "The user did not allow this tool call. Do not retry it unless they ask you to." };
      }
    }
    try {
      const result = await callMcpTool(server.url, binding.remoteName, args);
      const text = formatMcpToolResult(result);
      return result.isError ? { error: text } : text;
    } catch (error) {
      return { error: `The MCP call failed: ${explainFailure(error)}` };
    }
  };
}

/** Clears everything the bridge has learned. For tests. */
export function resetBridgedMcpState(): void {
  for (const key of [...servers.keys()]) {
    forget(key);
  }
  resetMcpSession();
  bindings.clear();
  reported.clear();
  inFlight = null;
}
