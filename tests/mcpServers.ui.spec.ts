import test, { mock } from "node:test";
import assert from "node:assert/strict";

declare global {
  // eslint-disable-next-line no-var
  var __mcpContainer: unknown;
}

function createLocalStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) { return store.has(key) ? store.get(key) : null; },
    setItem(key: string, value: string) { store.set(key, String(value)); },
    removeItem(key: string) { store.delete(key); },
    clear() { store.clear(); },
  } as unknown as Storage;
}

type FakeButton = { dataset: { serverLabel: string }; addEventListener(): void };

function createListContainer() {
  return {
    _innerHTML: "",
    buttons: [] as FakeButton[],
    set innerHTML(html: string) {
      this._innerHTML = html;
      const matches = [...html.matchAll(/data-server-label="([^"]+)"/g)];
      this.buttons = matches.map(label => ({ dataset: { serverLabel: label[1] }, addEventListener() {} }));
    },
    get innerHTML() { return this._innerHTML; },
    appendChild() {},
    querySelectorAll(selector: string) {
      return selector === ".mcp-server-remove" ? this.buttons : [];
    },
  };
}

function makeStubEl() {
  return {
    className: "", dataset: {}, textContent: "", innerHTML: "", id: "",
    children: [],
    classList: { add() {}, remove() {}, contains() { return false; } },
    setAttribute() {},
    appendChild() {},
    removeChild() {},
    addEventListener() {},
    querySelectorAll() { return []; },
  };
}

globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 0; }) as unknown as typeof requestAnimationFrame;
globalThis.window = globalThis.window || ({} as Window & typeof globalThis);
globalThis.document = {
  readyState: "complete",
  body: { appendChild() {} },
  head: { appendChild() {} },
  getElementById: (id: string) => (id === "mcp-servers-list" ? globalThis.__mcpContainer : null),
  createElement: () => makeStubEl(),
  addEventListener() {},
} as unknown as Document;

let dialogResponse = true;
const dialogMessages: string[] = [];
// Confirmations render through the in-app modal now; fake it so the stubbed
// DOM does not have to dispatch real button clicks.
mock.module(new URL("../src/ts/components/ui/appDialog.ts", import.meta.url).href, {
  namedExports: {
    canShowAppDialog: () => true,
    showAppDialog: async (options: { message: string; detail?: string }) => {
      dialogMessages.push(`${options.message} ${options.detail ?? ""}`);
      return dialogResponse;
    },
  },
});

const { getMCPServers, addMCPServer, requestMcpServerRemoval } =
  await import("../src/ts/services/mcpServers.ts");

test("addMCPServer persists unique servers and rejects duplicates", () => {
  const storage = createLocalStorage();
  globalThis.localStorage = storage;

  assert.deepEqual(getMCPServers(), []);

  const server = {
    displayName: "Local Dev",
    server_label: "local-dev",
    server_url: "http://localhost:9404/mcp",
    require_approval: "always",
  };

  assert.equal(addMCPServer(server), true);
  let stored = JSON.parse(storage.getItem("mcp_servers")!);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].server_label, "local-dev");

  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    assert.throws(() => addMCPServer(server), /already exists/);
  } finally {
    console.error = originalConsoleError;
  }
  stored = JSON.parse(storage.getItem("mcp_servers")!);
  assert.equal(stored.length, 1);
});

test("requestMcpServerRemoval removes confirmed servers and refreshes UI", async () => {
  const servers = [
    { displayName: "First Server", server_label: "first", server_url: "http://localhost:9001/mcp", require_approval: "always" },
    { displayName: "Second Server", server_label: "second", server_url: "http://localhost:9002/mcp", require_approval: "always" },
  ];
  globalThis.localStorage = createLocalStorage({ mcp_servers: JSON.stringify(servers) });
  globalThis.__mcpContainer = createListContainer();

  dialogMessages.length = 0;
  dialogResponse = true;
  (globalThis.window as unknown as { icon: () => string }).icon = () => "";

  const removed = await requestMcpServerRemoval("first");
  assert.equal(removed, true);
  assert.equal(dialogMessages.length, 1);
  assert.match(dialogMessages[0], /First Server/);

  const stored = JSON.parse(globalThis.localStorage.getItem("mcp_servers")!);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].server_label, "second");
});

test("requestMcpServerRemoval uses fallback label and does nothing when cancelled", async () => {
  const servers = [
    { displayName: "First Server", server_label: "first", server_url: "http://localhost:9001/mcp", require_approval: "always" },
  ];
  globalThis.localStorage = createLocalStorage({ mcp_servers: JSON.stringify(servers) });
  globalThis.__mcpContainer = createListContainer();

  dialogMessages.length = 0;
  dialogResponse = false;

  const result = await requestMcpServerRemoval("missing", "Fallback Server");
  assert.equal(result, false);
  assert.equal(dialogMessages.length, 1);
  assert.match(dialogMessages[0], /Fallback Server/);

  const stored = JSON.parse(globalThis.localStorage.getItem("mcp_servers")!);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].server_label, "first");
});

test("validateMcpServerUrl accepts http(s) and rejects other schemes and embedded credentials", async () => {
  const { validateMcpServerUrl } = await import("../src/ts/services/mcpServers.ts");
  assert.equal(validateMcpServerUrl("https://example.com/mcp"), null);
  assert.equal(validateMcpServerUrl("http://localhost:9404/mcp"), null);
  assert.match(validateMcpServerUrl("not a url") || "", /valid URL/);
  assert.match(validateMcpServerUrl("javascript:alert(1)") || "", /https:\/\/ or http:\/\//);
  assert.match(validateMcpServerUrl("ftp://example.com/") || "", /https:\/\/ or http:\/\//);
  assert.match(validateMcpServerUrl("https://user:secret@example.com/") || "", /credentials/);
});

test("MCP_SERVER_LABEL_PATTERN only allows provider-safe labels", async () => {
  const { MCP_SERVER_LABEL_PATTERN } = await import("../src/ts/services/mcpServers.ts");
  assert.ok(MCP_SERVER_LABEL_PATTERN.test("my_server-2"));
  assert.ok(!MCP_SERVER_LABEL_PATTERN.test("my server"));
  assert.ok(!MCP_SERVER_LABEL_PATTERN.test("2fast"));
  assert.ok(!MCP_SERVER_LABEL_PATTERN.test("mcp:evil"));
});
