import test from "node:test";
import assert from "node:assert/strict";

/** llama.cpp and the custom OpenAI-compatible endpoint: model listing and auth. */

globalThis.window = globalThis.window || ({} as Window & typeof globalThis);
const store: Record<string, string> = {};
globalThis.localStorage = {
  getItem(key: string) { return key in store ? store[key] : null; },
  setItem(key: string, value: string) { store[key] = value; },
  removeItem(key: string) { delete store[key]; },
} as unknown as Storage;

const { apiKeyStorageKey, STORAGE_KEYS } = await import("../src/ts/utils/storage/storage.ts");
const { config, parseModelIds } = await import("../src/config/config.ts");

interface Call { url: string; headers: Record<string, string> }

function mockFetch(response: { ok?: boolean; status?: number; data?: unknown; body?: string; throws?: boolean }): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string> | undefined) } });
    if (response.throws) throw new TypeError("Failed to fetch");
    const status = response.status ?? (response.ok === false ? 401 : 200);
    const text = response.body ?? JSON.stringify(response.data);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: "",
      json: async () => JSON.parse(text),
      text: async () => text,
    };
  }) as unknown as typeof fetch;
  return calls;
}

test("parseModelIds reads the OpenAI, bare-array, and llama-server shapes", () => {
  assert.deepEqual(parseModelIds({ data: [{ id: "a" }, { id: "b" }] }), ["a", "b"]);
  assert.deepEqual(parseModelIds(["a", 3, "b"]), ["a", "b"]);
  assert.deepEqual(parseModelIds({ models: [{ name: "qwen.gguf" }, { model: "m2" }] }), ["qwen.gguf", "m2"]);
  assert.equal(parseModelIds({ nope: true }), null);
  assert.equal(parseModelIds(null), null);
});

test("llama.cpp lists models from /v1/models and splits out embedding models", async () => {
  config.services.llamacpp.baseUrl = "http://localhost:8080/v1";
  const calls = mockFetch({ data: { object: "list", data: [{ id: "qwen3-8b-q4_k_m.gguf" }, { id: "nomic-embed-text" }] } });

  await config.services.llamacpp.fetchAndUpdateModels();

  assert.equal(calls[0].url, "http://localhost:8080/v1/models");
  assert.equal(calls[0].headers.Authorization, undefined, "no key, no bearer header");
  assert.deepEqual(config.services.llamacpp.models, ["qwen3-8b-q4_k_m.gguf"]);
  assert.deepEqual(config.services.llamacpp.embeddingModels, ["nomic-embed-text"]);
});

test("llama.cpp sends a stored --api-key as a bearer token", async () => {
  store[apiKeyStorageKey("llamacpp")] = "llama-secret";
  const calls = mockFetch({ data: { data: [{ id: "m" }] } });

  await config.services.llamacpp.fetchAndUpdateModels();

  assert.equal(calls[0].headers.Authorization, "Bearer llama-secret");
  delete store[apiKeyStorageKey("llamacpp")];
  config.services.llamacpp.apiKey = "";
});

test("an unreachable llama.cpp server reports an error entry", async () => {
  mockFetch({ throws: true });
  await config.services.llamacpp.fetchAndUpdateModels();
  assert.match(config.services.llamacpp.models[0], /^Error:/);
});

test("the custom endpoint asks for a base URL before fetching anything", async () => {
  config.services.custom.baseUrl = "";
  const calls = mockFetch({ data: { data: [] } });

  await config.services.custom.fetchAndUpdateModels();

  assert.equal(calls.length, 0);
  assert.deepEqual(config.services.custom.models, ["Set base URL to load models"]);
});

test("the custom endpoint uses its URL as entered and adds a typed model", async () => {
  config.services.custom.baseUrl = "https://inference.example.com/api/v2";
  store[STORAGE_KEYS.customModel] = "my-finetune";
  const calls = mockFetch({ data: { data: [{ id: "listed-model" }] } });

  await config.services.custom.fetchAndUpdateModels();

  assert.equal(calls[0].url, "https://inference.example.com/api/v2/models");
  assert.deepEqual(config.services.custom.models, ["my-finetune", "listed-model"]);
});

test("a typed model keeps the custom endpoint usable when it cannot list models", async () => {
  config.services.custom.baseUrl = "https://inference.example.com/v1";
  store[STORAGE_KEYS.customModel] = "my-finetune";
  mockFetch({ ok: false });

  await config.services.custom.fetchAndUpdateModels();

  assert.deepEqual(config.services.custom.models, ["my-finetune"]);
  delete store[STORAGE_KEYS.customModel];
});

test("normalizeServerUrlInput keeps custom prefixes, strips /v1 for local servers, and adds http://", async () => {
  // apiKeys.ts pulls in UI modules; give them the DOM globals they touch at import.
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!DOCTYPE html><body></body>");
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  const { normalizeServerUrlInput } = await import("../src/ts/services/apiKeys.ts");
  assert.equal(normalizeServerUrlInput("llamacpp", "http://box:8080/v1/"), "http://box:8080");
  assert.equal(normalizeServerUrlInput("llamacpp", "localhost:8080"), "http://localhost:8080");
  assert.equal(normalizeServerUrlInput("custom", "https://example.com/openai/v1/"), "https://example.com/openai/v1");
  assert.equal(normalizeServerUrlInput("custom", "ftp://example.com"), null);
  assert.equal(normalizeServerUrlInput("custom", "javascript:alert(1)"), null);
});

test("a failed llama.cpp fetch explains why, in the server's own words where it has them", async () => {
  config.services.llamacpp.baseUrl = "http://127.0.0.1:9931/v1";
  const cases: Array<[Parameters<typeof mockFetch>[0], RegExp]> = [
    [{ throws: true }, /Could not reach llama\.cpp at http:\/\/127\.0\.0\.1:9931\/v1\/models.*running.*cross-origin/],
    [{ status: 403, data: { error: { message: "Cross-origin request not allowed (see --cors-origins)" } } }, /--cors-origins/],
    [{ status: 403, data: { error: { message: "Browser requests must go through the router" } } }, /router's own port/],
    [{ status: 401, data: { error: { message: "Invalid API Key" } } }, /rejected the API key \(401\): Invalid API Key/],
    [{ status: 404, body: "File Not Found" }, /no models list.*without \/v1/],
    [{ status: 200, body: "<!doctype html><html></html>" }, /returned a web page/],
  ];
  for (const [response, expected] of cases) {
    mockFetch(response);
    await config.services.llamacpp.fetchAndUpdateModels();
    assert.match(config.services.llamacpp.lastFetchError || "", expected, JSON.stringify(response));
    assert.match(config.services.llamacpp.models[0], /^Error:/);
  }

  mockFetch({ data: { data: [{ id: "m" }] } });
  await config.services.llamacpp.fetchAndUpdateModels();
  assert.equal(config.services.llamacpp.lastFetchError, undefined, "cleared once it works");
});

test("modelDisplayName shows a llama-server model path as its file name", async () => {
  const { modelDisplayName } = await import("../src/ts/services/api/clientConfig.ts");
  assert.equal(modelDisplayName("/home/me/models/Qwen3-8B-Q4_K_M.gguf"), "Qwen3-8B-Q4_K_M");
  assert.equal(modelDisplayName("C:\\models\\gemma-4-12b.gguf"), "gemma-4-12b");
  assert.equal(modelDisplayName("~/llm/phi.gguf"), "phi");
  assert.equal(modelDisplayName("./phi-4.Q8_0.gguf"), "phi-4.Q8_0");
  assert.equal(modelDisplayName("qwen3-8b.gguf"), "qwen3-8b");
  assert.equal(modelDisplayName("qwen/qwen3.8-27b"), "qwen/qwen3.8-27b", "org/model ids are names, not paths");
  assert.equal(modelDisplayName("gpt-5.6-sol"), "gpt-5.6-sol");
  assert.equal(modelDisplayName("gemma4:latest"), "gemma4:latest");
});
