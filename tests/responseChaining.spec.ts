import test from "node:test";
import assert from "node:assert/strict";

/**
 * Chaining onto a previous response (`previous_response_id`) after a reply
 * that produced images. The provider re-includes everything that response
 * already saw, so the request must carry only what came after it.
 */

globalThis.window = globalThis.window || ({} as Window & typeof globalThis);
globalThis.localStorage = globalThis.localStorage || ({
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
} as unknown as Storage);

const { config } = await import("../src/config/config.ts");
config.defaultService = "openai";
config.services.openai.apiKey = "test-key";
config.services.xai.apiKey = "test-xai-key";

const { runTurn } = await import("../src/ts/services/api/requestClient.ts");

interface Body { input: Array<{ role?: string; content?: unknown }>; previous_response_id?: string }

function stub(bodies: Body[], fail?: (body: Body) => string | null): void {
  globalThis.fetch = (async (_endpoint: unknown, options: RequestInit) => {
    const body = JSON.parse(options.body as string) as Body;
    bodies.push(body);
    const error = fail?.(body);
    if (error) {
      return { ok: false, status: 400, statusText: "Bad Request", json: async () => ({ error: { message: error } }), text: async () => JSON.stringify({ error: { message: error } }) };
    }
    return { ok: true, json: async () => ({ id: "resp_new", output_text: "ok", output: [] }) };
  }) as unknown as typeof fetch;
}

const history = [
  { role: "user", content: "draw a cat", id: "u1" },
  { role: "assistant", content: "Here it is.", id: "a1", responseId: "resp_img", hasImages: true, service: "openai" },
  { role: "user", content: "make it orange", id: "u2" },
];

const userTexts = (body: Body) => body.input.filter(m => m.role === "user").map(m => String(m.content));

test("a chained request sends only the messages after the chained response", async () => {
  config.defaultService = "openai";
  const bodies: Body[] = [];
  stub(bodies);

  await runTurn({ inputMessages: history, model: "gpt-4o", stream: false });

  assert.equal(bodies[0].previous_response_id, "resp_img");
  assert.deepEqual(userTexts(bodies[0]), ["make it orange"], "earlier turns already travel with the chained response");
  assert.ok(!bodies[0].input.some(m => m.role === "assistant"), "the chained reply itself is not resent");
});

test("a response from another provider is never chained onto", async () => {
  config.defaultService = "xai";
  const bodies: Body[] = [];
  stub(bodies);

  await runTurn({ inputMessages: history, model: "grok-4", stream: false });

  assert.equal(bodies[0].previous_response_id, undefined);
  assert.deepEqual(userTexts(bodies[0]), ["draw a cat", "make it orange"]);
  config.defaultService = "openai";
});

test("an expired chained response falls back to sending the full history", async () => {
  config.defaultService = "openai";
  const bodies: Body[] = [];
  stub(bodies, body => (body.previous_response_id ? "Previous response with id 'resp_img' not found." : null));

  const result = await runTurn({ inputMessages: history, model: "gpt-4o", stream: false });

  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].previous_response_id, undefined);
  assert.deepEqual(userTexts(bodies[1]), ["draw a cat", "make it orange"]);
  assert.equal(result.outputText, "ok");
});
