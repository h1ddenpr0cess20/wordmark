import test from "node:test";
import assert from "node:assert/strict";

/**
 * llama-server keeps only `type: "function"` tools and drops the rest, so a
 * `type: "mcp"` tool never reached the model. For llama.cpp the app connects to
 * MCP servers itself: these tests stand a fake Streamable HTTP server behind
 * `fetch` and check the client, the function tools built from its listing, the
 * approval gate, and a whole llama.cpp turn that calls one.
 */

const confirmAnswers: boolean[] = [];
const confirmMessages: string[] = [];
globalThis.window = globalThis.window || ({} as Window & typeof globalThis);
(globalThis.window as unknown as { confirm: (message: string) => boolean }).confirm = (message: string) => {
  confirmMessages.push(message);
  return confirmAnswers.shift() ?? false;
};
globalThis.localStorage = globalThis.localStorage || ({
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
} as unknown as Storage);

const { config } = await import("../src/config/config.ts");
const { listMcpTools, callMcpTool, resetMcpSession, McpProtocolError } = await import("../src/ts/services/api/tools/mcpClient.ts");
const { formatMcpToolResult, getBridgedMcpHandler, resetBridgedMcpState, MCP_RESULT_CHAR_LIMIT } = await import("../src/ts/services/api/tools/mcpBridge.ts");
const { getEnabledToolDefinitions, prepareMcpTools, registerMcpServer, unregisterMcpServer } = await import("../src/ts/services/api/toolManager.ts");
const { runTurn } = await import("../src/ts/services/api/requestClient.ts");

config.enableFunctionCalling = true;

interface RpcCall {
  method: string;
  params: Record<string, unknown>;
  headers: Record<string, string>;
}

interface FakeServerOptions {
  tools?: Array<Record<string, unknown>>;
  pages?: Array<Array<Record<string, unknown>>>;
  sse?: boolean;
  sessionId?: string | null;
  callResult?: Record<string, unknown>;
  failList?: boolean;
}

/** A Streamable HTTP MCP server, recorded and served through `fetch`. */
function installFakeMcp(url: string, options: FakeServerOptions = {}) {
  const calls: RpcCall[] = [];
  const state = { expireSession: false, initializations: 0 };
  const sessionId = options.sessionId === undefined ? "sess-1" : options.sessionId;
  const tools = options.tools ?? [{ name: "lookup", description: "Look a word up", inputSchema: { type: "object", properties: { word: { type: "string" } } } }];

  const reply = (id: unknown, result: unknown, extraHeaders: Record<string, string> = {}): Response => {
    const body = JSON.stringify({ jsonrpc: "2.0", id, result });
    return options.sse
      ? new Response(`event: message\ndata: ${body}\n\n`, { headers: { "Content-Type": "text/event-stream", ...extraHeaders } })
      : new Response(body, { headers: { "Content-Type": "application/json", ...extraHeaders } });
  };

  const handler = async (_url: string, init: RequestInit): Promise<Response | null> => {
    if (_url !== url) {
      return null;
    }
    const headers = (init.headers || {}) as Record<string, string>;
    const body = JSON.parse(String(init.body));
    calls.push({ method: body.method, params: body.params, headers });
    if (state.expireSession && headers["Mcp-Session-Id"] && body.method !== "initialize") {
      state.expireSession = false;
      return new Response("session gone", { status: 404 });
    }
    switch (body.method) {
    case "initialize":
      state.initializations += 1;
      return reply(body.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } },
        sessionId ? { "Mcp-Session-Id": sessionId } : {});
    case "notifications/initialized":
      return new Response(null, { status: 202 });
    case "tools/list": {
      if (options.failList) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "listing exploded" } }), { headers: { "Content-Type": "application/json" } });
      }
      if (options.pages) {
        const index = body.params?.cursor ? Number(body.params.cursor) : 0;
        const next = index + 1 < options.pages.length ? { nextCursor: String(index + 1) } : {};
        return reply(body.id, { tools: options.pages[index], ...next });
      }
      return reply(body.id, { tools });
    }
    case "tools/call":
      return reply(body.id, options.callResult ?? { content: [{ type: "text", text: `defined ${(body.params.arguments as { word?: string }).word}` }] });
    default:
      return new Response("unknown", { status: 400 });
    }
  };
  return { calls, state, handler };
}

type Handler = (url: string, init: RequestInit) => Promise<Response | null>;

function installFetch(...handlers: Handler[]): void {
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    for (const handler of handlers) {
      const response = await handler(url, init);
      if (response) {
        return response;
      }
    }
    throw new TypeError(`Failed to fetch ${url}`);
  }) as unknown as typeof fetch;
}

function reset(): void {
  resetBridgedMcpState();
  confirmAnswers.length = 0;
  confirmMessages.length = 0;
}

test("the client performs the handshake, then lists tools with the negotiated headers", async () => {
  reset();
  const url = "http://mcp.test/handshake";
  const server = installFakeMcp(url);
  installFetch(server.handler);

  const tools = await listMcpTools(url);

  assert.deepEqual(server.calls.map(call => call.method), ["initialize", "notifications/initialized", "tools/list"]);
  assert.equal(tools[0].name, "lookup");
  const [init, initialized, list] = server.calls;
  assert.match(init.headers.Accept, /application\/json/);
  assert.match(init.headers.Accept, /text\/event-stream/);
  assert.equal(init.headers["MCP-Protocol-Version"], undefined, "the version is only known after initialize");
  assert.equal(initialized.headers["MCP-Protocol-Version"], "2025-03-26");
  assert.equal(list.headers["Mcp-Session-Id"], "sess-1");
  assert.equal(list.headers["MCP-Protocol-Version"], "2025-03-26");
});

test("the client reuses its session for later calls", async () => {
  reset();
  const url = "http://mcp.test/reuse";
  const server = installFakeMcp(url);
  installFetch(server.handler);

  await listMcpTools(url);
  const result = await callMcpTool(url, "lookup", { word: "ink" });

  assert.equal(server.state.initializations, 1);
  assert.deepEqual(server.calls.map(call => call.method), ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  assert.deepEqual(server.calls[3].params, { name: "lookup", arguments: { word: "ink" } });
  assert.equal(result.content?.[0].text, "defined ink");
});

test("a server that sends no session id is used without one", async () => {
  reset();
  const url = "http://mcp.test/sessionless";
  const server = installFakeMcp(url, { sessionId: null });
  installFetch(server.handler);

  await listMcpTools(url);

  assert.equal(server.calls.every(call => call.headers["Mcp-Session-Id"] === undefined), true);
});

test("the client reads answers sent as an event stream", async () => {
  reset();
  const url = "http://mcp.test/sse";
  const server = installFakeMcp(url, { sse: true });
  installFetch(server.handler);

  const tools = await listMcpTools(url);
  const result = await callMcpTool(url, "lookup", { word: "quill" });

  assert.equal(tools.length, 1);
  assert.equal(result.content?.[0].text, "defined quill");
});

test("the client follows pagination cursors", async () => {
  reset();
  const url = "http://mcp.test/pages";
  const server = installFakeMcp(url, { pages: [[{ name: "a" }], [{ name: "b" }], [{ name: "c" }]] });
  installFetch(server.handler);

  const tools = await listMcpTools(url);

  assert.deepEqual(tools.map(tool => tool.name), ["a", "b", "c"]);
});

test("a session the server has forgotten is replaced and the request retried", async () => {
  reset();
  const url = "http://mcp.test/expiry";
  const server = installFakeMcp(url);
  installFetch(server.handler);

  await listMcpTools(url);
  server.state.expireSession = true;
  const result = await callMcpTool(url, "lookup", { word: "again" });

  assert.equal(server.state.initializations, 2, "a second handshake follows the 404");
  assert.equal(result.content?.[0].text, "defined again");
});

test("a server's own error is reported as a protocol error", async () => {
  reset();
  const url = "http://mcp.test/error";
  const server = installFakeMcp(url, { failList: true });
  installFetch(server.handler);

  await assert.rejects(() => listMcpTools(url), (error: unknown) => {
    assert.ok(error instanceof McpProtocolError);
    assert.match((error as Error).message, /listing exploded/);
    assert.equal((error as InstanceType<typeof McpProtocolError>).code, -32603);
    return true;
  });
});

test("an HTTP failure names the status and quotes the body", async () => {
  reset();
  installFetch(async () => new Response("no token supplied", { status: 401 }));

  await assert.rejects(() => listMcpTools("http://mcp.test/auth"), /HTTP 401.*no token supplied/);
});

test("a failed handshake is not remembered", async () => {
  reset();
  const url = "http://mcp.test/flaky";
  const server = installFakeMcp(url);
  let down = true;
  installFetch(async (target, init) => (down ? new Response("busy", { status: 503 }) : server.handler(target, init)));

  await assert.rejects(() => listMcpTools(url), /HTTP 503/);
  down = false;
  assert.equal((await listMcpTools(url)).length, 1);
  resetMcpSession(url);
});

test("tool results are flattened to text a model can read", () => {
  assert.equal(formatMcpToolResult({ content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] }), "one\ntwo");
  assert.match(formatMcpToolResult({ content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }), /image content \(image\/png\)/);
  assert.equal(formatMcpToolResult({ content: [{ type: "resource", resource: { uri: "file:///a", text: "inline" } }] }), "inline");
  assert.equal(formatMcpToolResult({ content: [], structuredContent: { ok: true } }), "{\"ok\":true}");
  assert.equal(formatMcpToolResult({ content: [] }), "The tool returned no output.");
  const long = formatMcpToolResult({ content: [{ type: "text", text: "x".repeat(MCP_RESULT_CHAR_LIMIT + 50) }] });
  assert.match(long, /50 more characters not shown/);
  assert.ok(long.length < MCP_RESULT_CHAR_LIMIT + 100);
});

test("for llama.cpp an MCP server's tools become function tools, not an mcp tool", async () => {
  reset();
  const url = "http://localhost:9404/mcp";
  const server = installFakeMcp(url, {
    tools: [
      { name: "lookup", description: "Look a word up", inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { word: { type: "string" } }, required: ["word"] } },
      { name: "no.args" },
      { name: "has space" },
    ],
  });
  installFetch(server.handler);
  registerMcpServer({ server_label: "dict", server_url: url, displayName: "Dictionary", require_approval: "never" });

  try {
    await prepareMcpTools("llamacpp");
    const defs = getEnabledToolDefinitions("llamacpp", "model");
    const bridged = defs.filter(def => typeof def.name === "string" && def.name.startsWith("dict__"));

    assert.equal(defs.some(def => def.type === "mcp"), false, "llama-server would silently drop it");
    assert.deepEqual(bridged.map(def => def.name), ["dict__lookup", "dict__no_args", "dict__has_space"]);
    const lookup = bridged[0];
    assert.equal(lookup.type, "function");
    assert.equal(lookup.description, "Look a word up");
    assert.equal(lookup.strict, false, "a missing strict is read as true by llama-server");
    assert.deepEqual(lookup.parameters, { type: "object", properties: { word: { type: "string" } }, required: ["word"] });
    assert.deepEqual(bridged[1].parameters, { type: "object", properties: {} }, "a tool with no schema still gets an object schema");
    assert.match(String(bridged[1].description), /no\.args.*Dictionary/);
    for (const def of bridged) {
      assert.match(String(def.name), /^[A-Za-z0-9_-]{1,64}$/);
    }
  } finally {
    unregisterMcpServer("dict");
  }
});

test("providers that run MCP themselves still get the mcp tool", async () => {
  reset();
  const url = "https://mcp.example.com/mcp";
  installFetch(async () => null);
  registerMcpServer({ server_label: "remote", server_url: url, require_approval: "never" });

  try {
    await prepareMcpTools("openai");
    const defs = getEnabledToolDefinitions("openai", "gpt-4o");
    const mcp = defs.find(def => def.type === "mcp");
    assert.equal(mcp?.server_url, url);
    assert.equal(defs.some(def => def.name?.startsWith("remote__")), false);
  } finally {
    unregisterMcpServer("remote");
  }
});

test("two servers exposing the same tool name get different function names", async () => {
  reset();
  const urlA = "http://localhost:9501/mcp";
  const urlB = "http://localhost:9502/mcp";
  const a = installFakeMcp(urlA, { tools: [{ name: "search" }] });
  const b = installFakeMcp(urlB, { tools: [{ name: "search" }] });
  installFetch(a.handler, b.handler);
  registerMcpServer({ server_label: "one", server_url: urlA });
  registerMcpServer({ server_label: "two", server_url: urlB });

  try {
    await prepareMcpTools("llamacpp");
    const names = getEnabledToolDefinitions("llamacpp", "model").map(def => def.name).filter(name => /^(one|two)__/.test(String(name)));
    assert.deepEqual(names.sort(), ["one__search", "two__search"]);
  } finally {
    unregisterMcpServer("one");
    unregisterMcpServer("two");
  }
});

test("a very long tool name is cut to the length providers accept", async () => {
  reset();
  const url = "http://localhost:9503/mcp";
  const server = installFakeMcp(url, { tools: [{ name: "a".repeat(90) }, { name: "a".repeat(91) }] });
  installFetch(server.handler);
  registerMcpServer({ server_label: "long", server_url: url });

  try {
    await prepareMcpTools("llamacpp");
    const names = getEnabledToolDefinitions("llamacpp", "model").map(def => String(def.name)).filter(name => name.startsWith("long__"));
    assert.equal(names.length, 2);
    assert.equal(new Set(names).size, 2, "cutting must not make two tools share a name");
    for (const name of names) {
      assert.ok(name.length <= 64);
    }
  } finally {
    unregisterMcpServer("long");
  }
});

test("a server that cannot be listed contributes no tools and does not break the turn", async () => {
  reset();
  const url = "http://localhost:9504/mcp";
  let attempts = 0;
  installFetch(async () => { attempts += 1; throw new TypeError("Failed to fetch"); });
  registerMcpServer({ server_label: "down", server_url: url });

  try {
    await assert.doesNotReject(() => prepareMcpTools("llamacpp"));
    assert.ok(attempts > 0, "the server was tried");
    assert.equal(getEnabledToolDefinitions("llamacpp", "model").some(def => def.name?.startsWith("down__")), false);
    assert.equal(getEnabledToolDefinitions("llamacpp", "model").some(def => def.type === "mcp"), false, "and the mcp tool is not sent instead");

    // The failure is remembered briefly, so the next message does not retry a dead server.
    const before = attempts;
    await prepareMcpTools("llamacpp");
    assert.equal(attempts, before);
  } finally {
    unregisterMcpServer("down");
  }
});

test("a server outside the allowed tool keys is not contacted", async () => {
  reset();
  const url = "http://localhost:9505/mcp";
  const server = installFakeMcp(url);
  installFetch(server.handler);
  registerMcpServer({ server_label: "skipped", server_url: url });

  try {
    await prepareMcpTools("llamacpp", ["builtin:web_search"]);
    assert.equal(server.calls.length, 0, "the allow-list excludes it");
    assert.equal(getEnabledToolDefinitions("llamacpp", "model", ["mcp:skipped"]).some(def => def.name?.startsWith("skipped__")), false);

    await prepareMcpTools("llamacpp", ["mcp:skipped"]);
    assert.ok(server.calls.length > 0, "the same server is contacted once it is allowed");
    assert.equal(getEnabledToolDefinitions("llamacpp", "model", ["mcp:skipped"]).some(def => def.name === "skipped__lookup"), true);
  } finally {
    unregisterMcpServer("skipped");
  }
});

test("calling a bridged tool asks first and forwards only when allowed", async () => {
  reset();
  const url = "http://localhost:9506/mcp";
  const server = installFakeMcp(url);
  installFetch(server.handler);
  registerMcpServer({ server_label: "ask", server_url: url, require_approval: "always" });

  try {
    await prepareMcpTools("llamacpp");
    const handler = getBridgedMcpHandler("ask__lookup");
    assert.ok(handler, "the bridge hands out a handler for its own tools");

    confirmAnswers.push(false);
    const denied = await handler({ word: "no" });
    assert.match(String((denied as { error: string }).error), /did not allow/);
    assert.equal(server.calls.some(call => call.method === "tools/call"), false, "nothing is sent without consent");
    assert.match(confirmMessages.at(-1) || "", /ask.*lookup/s);
    assert.match(confirmMessages.at(-1) || "", /"word": "no"/);

    confirmAnswers.push(true);
    assert.equal(await handler({ word: "yes" }), "defined yes");
  } finally {
    unregisterMcpServer("ask");
  }
});

test("a server set to never ask is called without a prompt", async () => {
  reset();
  const url = "http://localhost:9507/mcp";
  const server = installFakeMcp(url);
  installFetch(server.handler);
  registerMcpServer({ server_label: "free", server_url: url, require_approval: "never" });

  try {
    await prepareMcpTools("llamacpp");
    const result = await getBridgedMcpHandler("free__lookup")!({ word: "go" });
    assert.equal(result, "defined go");
    assert.equal(confirmMessages.length, 0);
  } finally {
    unregisterMcpServer("free");
  }
});

test("a tool that reports an error comes back as an error the model can read", async () => {
  reset();
  const url = "http://localhost:9508/mcp";
  const server = installFakeMcp(url, { callResult: { isError: true, content: [{ type: "text", text: "word not found" }] } });
  installFetch(server.handler);
  registerMcpServer({ server_label: "bad", server_url: url, require_approval: "never" });

  try {
    await prepareMcpTools("llamacpp");
    assert.deepEqual(await getBridgedMcpHandler("bad__lookup")!({ word: "zzz" }), { error: "word not found" });
  } finally {
    unregisterMcpServer("bad");
  }
});

test("a function name the bridge did not hand out has no handler", () => {
  reset();
  assert.equal(getBridgedMcpHandler("dict__lookup"), undefined);
  assert.equal(getBridgedMcpHandler("constructor"), undefined);
});

test("a llama.cpp turn lists the server's tools, runs the call the model makes, and returns the result", async () => {
  reset();
  const url = "http://localhost:9509/mcp";
  const server = installFakeMcp(url);
  const llamaBodies: Array<{ tools?: Array<Record<string, unknown>>; input: Array<Record<string, unknown>> }> = [];
  let modelCalls = 0;
  const llama: Handler = async (target, init) => {
    if (!target.endsWith("/responses")) {
      return null;
    }
    llamaBodies.push(JSON.parse(String(init.body)));
    modelCalls += 1;
    const payload = modelCalls === 1
      ? { id: "resp_1", output_text: "", output: [{ type: "function_call", name: "turn__lookup", arguments: "{\"word\":\"ink\"}", call_id: "call_1" }] }
      : { id: "resp_2", output_text: "Ink is a coloured liquid.", output: [] };
    return new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json" } });
  };
  installFetch(server.handler, llama);
  registerMcpServer({ server_label: "turn", server_url: url, require_approval: "always" });
  const previousService = config.defaultService;
  config.defaultService = "llamacpp";
  confirmAnswers.push(true);

  try {
    const result = await runTurn({
      inputMessages: [{ role: "user", content: "define ink", id: "u1" }],
      model: "qwen.gguf",
      stream: false,
    });

    assert.equal(result.outputText, "Ink is a coloured liquid.");
    assert.equal(llamaBodies.length, 2);

    const offered = llamaBodies[0].tools || [];
    assert.equal(offered.some(tool => tool.type === "mcp"), false);
    const lookup = offered.find(tool => tool.name === "turn__lookup");
    assert.equal(lookup?.type, "function", "the server's tool reached the model as a function");

    const output = llamaBodies[1].input.find(item => item.type === "function_call_output");
    assert.equal(output?.call_id, "call_1");
    assert.equal(output?.output, "defined ink");
    assert.equal(llamaBodies[1].input.some(item => item.type === "function_call" && item.name === "turn__lookup"), true);
    assert.equal(server.calls.filter(call => call.method === "tools/call").length, 1);
  } finally {
    config.defaultService = previousService;
    unregisterMcpServer("turn");
  }
});

test("a llama.cpp turn whose call is denied tells the model so and still finishes", async () => {
  reset();
  const url = "http://localhost:9510/mcp";
  const server = installFakeMcp(url);
  const llamaBodies: Array<{ input: Array<Record<string, unknown>> }> = [];
  let modelCalls = 0;
  const llama: Handler = async (target, init) => {
    if (!target.endsWith("/responses")) {
      return null;
    }
    llamaBodies.push(JSON.parse(String(init.body)));
    modelCalls += 1;
    const payload = modelCalls === 1
      ? { id: "resp_1", output_text: "", output: [{ type: "function_call", name: "deny__lookup", arguments: "{\"word\":\"ink\"}", call_id: "call_1" }] }
      : { id: "resp_2", output_text: "Understood.", output: [] };
    return new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json" } });
  };
  installFetch(server.handler, llama);
  registerMcpServer({ server_label: "deny", server_url: url, require_approval: "always" });
  const previousService = config.defaultService;
  config.defaultService = "llamacpp";
  confirmAnswers.push(false);

  try {
    const result = await runTurn({
      inputMessages: [{ role: "user", content: "define ink", id: "u1" }],
      model: "qwen.gguf",
      stream: false,
    });

    assert.equal(result.outputText, "Understood.");
    const output = llamaBodies[1].input.find(item => item.type === "function_call_output");
    assert.match(String(output?.output), /did not allow/);
    assert.equal(server.calls.some(call => call.method === "tools/call"), false);
  } finally {
    config.defaultService = previousService;
    unregisterMcpServer("deny");
  }
});
