/**
 * A minimal Model Context Protocol client for the Streamable HTTP transport.
 *
 * @remarks
 * Providers that run MCP themselves (OpenAI, xAI) never need this: they open
 * the connection. llama.cpp does not, so for it the browser connects instead —
 * it performs the `initialize` handshake, lists the server's tools, and calls
 * them on the model's behalf (see {@link ./mcpBridge.ts}).
 *
 * Only what a tool-calling client needs is implemented: one JSON-RPC message
 * per POST, answered either with a JSON body or with a server-sent-event
 * stream that carries the response. The older HTTP+SSE transport (a separate
 * `/sse` endpoint) is not supported.
 *
 * Requests come straight from the page, so the server must answer CORS
 * preflights and, for session-based servers, expose the `Mcp-Session-Id`
 * response header; without that header the client simply works sessionless.
 */

/** The protocol revision this client offers; the server may answer with an older one. */
const PROTOCOL_VERSION = "2025-06-18";

/** Version string the client reports to servers. */
const CLIENT_VERSION = "1.0";

/** Longest the handshake and `tools/list` may take before the attempt is abandoned. */
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/** Longest a `tools/call` may run; tools can legitimately be slow. */
const DEFAULT_CALL_TIMEOUT_MS = 120_000;

/** Stops a server that keeps handing out cursors from paging forever. */
const MAX_LIST_PAGES = 20;

/** How much of an error response body is quoted back in an error message. */
const ERROR_BODY_PREVIEW = 200;

/** A tool as a server describes it in `tools/list`. */
export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

/** One block of a `tools/call` result. */
export interface McpContentBlock {
  type: string;
  text?: string;
  mimeType?: string;
  data?: string;
  uri?: string;
  name?: string;
  resource?: { uri?: string; text?: string; mimeType?: string; blob?: string };
  [key: string]: unknown;
}

/** The result of `tools/call`. */
export interface McpCallResult {
  content?: McpContentBlock[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** Options shared by the exported operations. */
export interface McpRequestOptions {
  /** Aborts the operation when fired. */
  signal?: AbortSignal;
  /** Overrides the operation's default timeout, in milliseconds. */
  timeoutMs?: number;
}

/** A failure reported by the server itself, as opposed to the network or transport. */
export class McpProtocolError extends Error {
  readonly code: number | null;

  constructor(message: string, code: number | null = null) {
    super(message);
    this.name = "McpProtocolError";
    this.code = code;
  }
}

/** A non-success HTTP status from the server. */
class McpHttpError extends Error {
  readonly status: number;

  constructor(status: number, detail: string) {
    super(`The MCP server answered HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "McpHttpError";
    this.status = status;
  }
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
  method?: string;
}

/** Connection state kept for one server URL. */
interface McpSession {
  url: string;
  sessionId: string | null;
  protocolVersion: string;
  nextId: number;
  ready: Promise<void> | null;
}

const sessions = new Map<string, McpSession>();

/** Forgets what is known about a server, so the next operation starts a fresh session. */
export function resetMcpSession(url?: string): void {
  if (url === undefined) {
    sessions.clear();
    return;
  }
  sessions.delete(url);
}

/**
 * Lists every tool a server offers, following pagination.
 *
 * @param url - The server's MCP endpoint.
 * @returns The tools in the order the server returned them.
 * @throws When the server cannot be reached, answers an error, or breaks protocol.
 */
export async function listMcpTools(url: string, options: McpRequestOptions = {}): Promise<McpToolInfo[]> {
  const tools: McpToolInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const result = await sendRequest(url, "tools/list", cursor ? { cursor } : {}, options, DEFAULT_REQUEST_TIMEOUT_MS) as
      { tools?: unknown; nextCursor?: unknown } | null;
    const batch = Array.isArray(result?.tools) ? result.tools : [];
    for (const entry of batch) {
      if (entry && typeof entry === "object" && typeof (entry as McpToolInfo).name === "string" && (entry as McpToolInfo).name) {
        tools.push(entry as McpToolInfo);
      }
    }
    if (typeof result?.nextCursor !== "string" || !result.nextCursor) {
      break;
    }
    cursor = result.nextCursor;
  }
  return tools;
}

/**
 * Calls one tool on a server.
 *
 * @param name - The tool's own name (not the function name the model sees).
 * @param args - The tool's arguments.
 * @returns The server's result. A tool that ran and failed comes back with
 * `isError: true`; only a failure to run it at all throws.
 */
export async function callMcpTool(
  url: string,
  name: string,
  args: Record<string, unknown>,
  options: McpRequestOptions = {},
): Promise<McpCallResult> {
  const result = await sendRequest(url, "tools/call", { name, arguments: args }, options, DEFAULT_CALL_TIMEOUT_MS);
  return (result && typeof result === "object" ? result : {}) as McpCallResult;
}

/**
 * Sends one request, starting the session first if needed. A session the
 * server has since forgotten (HTTP 404 on a request that carried its id) is
 * replaced once and the request retried.
 */
async function sendRequest(
  url: string,
  method: string,
  params: Record<string, unknown>,
  options: McpRequestOptions,
  defaultTimeoutMs: number,
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const deadline = createDeadline(timeoutMs, options.signal);
  try {
    const session = await ensureSession(url, deadline.signal);
    try {
      return await rpc(session, method, params, deadline.signal);
    } catch (error) {
      if (error instanceof McpHttpError && error.status === 404 && session.sessionId) {
        sessions.delete(url);
        const fresh = await ensureSession(url, deadline.signal);
        return await rpc(fresh, method, params, deadline.signal);
      }
      throw error;
    }
  } catch (error) {
    if (deadline.timedOut()) {
      throw new Error(`The MCP server did not answer within ${Math.round(timeoutMs / 1000)} seconds`);
    }
    throw error;
  } finally {
    deadline.release();
  }
}

/** Performs the `initialize` handshake once per server, sharing it between concurrent callers. */
async function ensureSession(url: string, signal: AbortSignal): Promise<McpSession> {
  let session = sessions.get(url);
  if (!session) {
    session = { url, sessionId: null, protocolVersion: PROTOCOL_VERSION, nextId: 1, ready: null };
    sessions.set(url, session);
  }
  if (!session.ready) {
    const starting = session;
    starting.ready = initialize(starting, signal).catch(error => {
      // A failed handshake must not poison the next attempt.
      if (sessions.get(url) === starting) {
        sessions.delete(url);
      }
      throw error;
    });
  }
  await session.ready;
  return session;
}

async function initialize(session: McpSession, signal: AbortSignal): Promise<void> {
  const result = await rpc(session, "initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "Wordmark", version: CLIENT_VERSION },
  }, signal, { handshake: true }) as { protocolVersion?: unknown } | null;
  if (typeof result?.protocolVersion === "string" && result.protocolVersion) {
    session.protocolVersion = result.protocolVersion;
  }
  await notify(session, "notifications/initialized", signal);
}

/** Sends a JSON-RPC notification, which the server acknowledges without a body. */
async function notify(session: McpSession, method: string, signal: AbortSignal): Promise<void> {
  const response = await post(session, { jsonrpc: "2.0", method }, signal, { handshake: false });
  // Nothing in the body matters; drain it so the connection is released.
  await response.arrayBuffer().catch(() => undefined);
}

/** Sends a JSON-RPC request and resolves with its `result`. */
async function rpc(
  session: McpSession,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  mode: { handshake: boolean } = { handshake: false },
): Promise<unknown> {
  const id = session.nextId;
  session.nextId += 1;
  const response = await post(session, { jsonrpc: "2.0", id, method, params }, signal, mode);

  if (mode.handshake) {
    const issued = response.headers.get("Mcp-Session-Id");
    if (issued) {
      session.sessionId = issued;
    }
  }

  const message = await readResponseMessage(response, id);
  if (message.error) {
    throw new McpProtocolError(message.error.message || "The MCP server reported an error", message.error.code ?? null);
  }
  return message.result;
}

async function post(
  session: McpSession,
  body: Record<string, unknown>,
  signal: AbortSignal,
  mode: { handshake: boolean },
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (!mode.handshake) {
    headers["MCP-Protocol-Version"] = session.protocolVersion;
  }
  if (session.sessionId) {
    headers["Mcp-Session-Id"] = session.sessionId;
  }
  const response = await fetch(session.url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    throw new McpHttpError(response.status, await errorPreview(response));
  }
  return response;
}

/** The start of an error response's body, for the message shown to the user. */
async function errorPreview(response: Response): Promise<string> {
  try {
    const text = (await response.text()).replace(/\s+/g, " ").trim();
    return text.length > ERROR_BODY_PREVIEW ? `${text.slice(0, ERROR_BODY_PREVIEW)}…` : text;
  } catch {
    return "";
  }
}

/** Reads the JSON-RPC response to request `id`, from either a JSON body or an event stream. */
async function readResponseMessage(response: Response, id: number): Promise<JsonRpcMessage> {
  const contentType = (response.headers.get("Content-Type") || "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    const message = await readEventStream(response, id);
    if (!message) {
      throw new McpProtocolError("The MCP server closed the stream without answering");
    }
    return message;
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new McpProtocolError("The MCP server answered with something that is not JSON");
  }
  const match = findResponse(parsed, id);
  if (!match) {
    throw new McpProtocolError("The MCP server's answer did not match the request");
  }
  return match;
}

/** Picks the response to `id` out of one JSON-RPC message or a batch of them. */
function findResponse(payload: unknown, id: number): JsonRpcMessage | null {
  const candidates = Array.isArray(payload) ? payload : [payload];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === "object") {
      const message = candidate as JsonRpcMessage;
      if (message.id === id && !message.method && ("result" in message || "error" in message)) {
        return message;
      }
    }
  }
  return null;
}

/**
 * Reads server-sent events until the response to `id` arrives, then stops, so a
 * server that leaves the stream open does not hold the call up.
 */
async function readEventStream(response: Response, id: number): Promise<JsonRpcMessage | null> {
  const reader = response.body?.getReader();
  if (!reader) {
    return scanEvents(await response.text(), id).message;
  }
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value) {
        buffered += decoder.decode(value, { stream: !done });
      }
      const scanned = scanEvents(buffered, id);
      if (scanned.message) {
        return scanned.message;
      }
      buffered = scanned.rest;
      if (done) {
        return scanEvents(`${buffered}\n\n`, id).message;
      }
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

/**
 * Parses the complete events in `text`. Returns the response to `id` when one
 * is found, and otherwise the unfinished tail to prepend to the next chunk.
 */
function scanEvents(text: string, id: number): { message: JsonRpcMessage | null; rest: string } {
  const normalized = text.replace(/\r\n?/g, "\n");
  const events = normalized.split("\n\n");
  const rest = events.pop() ?? "";
  for (const event of events) {
    const data = event
      .split("\n")
      .filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) {
      continue;
    }
    try {
      const message = findResponse(JSON.parse(data), id);
      if (message) {
        return { message, rest: "" };
      }
    } catch {
      /* not JSON (a keep-alive or comment); skip it */
    }
  }
  return { message: null, rest };
}

/**
 * An abort signal that fires on the caller's signal or after `timeoutMs`,
 * remembering which, so a timeout can be reported as one.
 */
function createDeadline(timeoutMs: number, external?: AbortSignal) {
  const controller = new AbortController();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) {
      controller.abort();
    } else {
      external.addEventListener("abort", onExternalAbort);
    }
  }
  return {
    signal: controller.signal,
    timedOut: () => expired,
    release: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}
