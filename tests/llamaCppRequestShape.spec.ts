import test from "node:test";
import assert from "node:assert/strict";

/**
 * llama-server converts Responses input into chat-completion messages and
 * rejects any item it cannot classify ("Cannot determine type of 'item'").
 * `classify` mirrors its rules (tools/server/server-chat.cpp), so the request
 * this app builds for llama.cpp can be checked item by item.
 */

globalThis.window = globalThis.window || ({} as Window & typeof globalThis);
globalThis.localStorage = globalThis.localStorage || ({
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
} as unknown as Storage);

const { config } = await import("../src/config/config.ts");
const { runTurn } = await import("../src/ts/services/api/requestClient.ts");
const { toolImplementations } = await import("../src/ts/services/toolImplementations.ts");

type Item = Record<string, unknown>;

function classify(raw: Item): string {
  const item = { ...raw };
  if (typeof item.content === "string") {
    item.content = [{ type: "input_text", text: item.content }];
  }
  const role = item.role;
  if (Array.isArray(item.content) && (role === "user" || role === "system" || role === "developer")) {
    return "input_message";
  }
  if (role === "assistant" && item.type === "message") {
    return "output_message";
  }
  if (item.type === "function_call" && typeof item.arguments === "string" && typeof item.call_id === "string" && typeof item.name === "string") {
    return "function_call";
  }
  if (item.type === "function_call_output" && typeof item.call_id === "string" && (typeof item.output === "string" || Array.isArray(item.output))) {
    return "function_call_output";
  }
  if (item.type === "reasoning" && Array.isArray(item.summary)) {
    return "reasoning";
  }
  throw new Error(`Cannot determine type of 'item': ${JSON.stringify(raw)}`);
}

function captureBodies(replies: Array<{ output: unknown[]; output_text: string }>): Item[][] {
  const inputs: Item[][] = [];
  let call = 0;
  globalThis.fetch = (async (_endpoint: unknown, options: RequestInit) => {
    inputs.push(JSON.parse(options.body as string).input);
    const reply = replies[Math.min(call, replies.length - 1)];
    call += 1;
    return { ok: true, json: async () => ({ id: `resp_${call}`, ...reply }) };
  }) as unknown as typeof fetch;
  return inputs;
}

test("a multi-turn llama.cpp request contains only items llama-server can classify", async () => {
  config.defaultService = "llamacpp";
  toolImplementations.note_it = async () => "noted";
  const inputs = captureBodies([
    { output: [{ type: "function_call", name: "note_it", arguments: "{}", call_id: "call_1" }], output_text: "" },
    { output: [], output_text: "done" },
  ]);

  await runTurn({
    inputMessages: [
      { role: "user", content: "first question", id: "u1" },
      { role: "assistant", content: "first answer", id: "a1" },
      { role: "user", content: "second question", id: "u2" },
    ],
    model: "/models/qwen.gguf",
    stream: false,
  });

  assert.equal(inputs.length, 2, "the tool call earns a second request");
  for (const input of inputs) {
    for (const item of input) {
      classify(item);
    }
  }
  assert.ok(inputs[0].some(item => item.role === "assistant" && item.type === "message"));
  config.defaultService = "openai";
});
