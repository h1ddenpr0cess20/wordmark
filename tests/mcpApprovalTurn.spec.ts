import test from "node:test";
import assert from "node:assert/strict";

/**
 * The approval loop at the request-client level: a response that ends on an
 * `mcp_approval_request` must not end the turn. The user is asked, and the
 * answer goes back in the next request together with the MCP items it refers
 * to, since requests are stateless.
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
config.defaultService = "openai";
config.services.openai.apiKey = "test-key";
config.services.openai.baseUrl = "https://api.openai.com/v1";

const { runTurn } = await import("../src/ts/services/api/requestClient.ts");

interface RequestBody {
  input: Array<Record<string, unknown>>;
}

const approvalOutput = [
  { type: "mcp_list_tools", id: "mcpl_1", server_label: "docs", tools: [{ name: "delete", input_schema: {} }] },
  { type: "mcp_approval_request", id: "mcpr_1", server_label: "docs", name: "delete", arguments: "{\"id\":7}" },
];

function stubApprovalTurn(bodies: RequestBody[]): void {
  let call = 0;
  globalThis.fetch = (async (_endpoint: unknown, options: RequestInit) => {
    bodies.push(JSON.parse(options.body as string));
    call += 1;
    return call === 1
      ? { ok: true, json: async () => ({ id: "resp_1", output_text: "", output: approvalOutput }) }
      : { ok: true, json: async () => ({ id: "resp_2", output_text: "deleted", output: [] }) };
  }) as unknown as typeof fetch;
}

test("an approved MCP call is answered in a follow-up request carrying the MCP context", async () => {
  const bodies: RequestBody[] = [];
  stubApprovalTurn(bodies);
  confirmAnswers.push(true);

  const result = await runTurn({
    inputMessages: [{ role: "user", content: "delete doc 7" }],
    model: "gpt-4o",
    stream: false,
  });

  assert.equal(bodies.length, 2, "the approval should trigger a second request");
  assert.match(confirmMessages.at(-1) || "", /docs.*delete/s);
  const types = bodies[1].input.map(item => item.type);
  assert.deepEqual(types.slice(-3), ["mcp_list_tools", "mcp_approval_request", "mcp_approval_response"]);
  const answer = bodies[1].input.at(-1)!;
  assert.equal(answer.approval_request_id, "mcpr_1");
  assert.equal(answer.approve, true);
  const request = bodies[1].input.at(-2)!;
  assert.equal(request.id, "mcpr_1");
  assert.equal(request.arguments, "{\"id\":7}");
  assert.equal(result.outputText, "deleted");
});

test("a denied MCP call is reported back as a denial", async () => {
  const bodies: RequestBody[] = [];
  stubApprovalTurn(bodies);
  confirmAnswers.push(false);

  await runTurn({
    inputMessages: [{ role: "user", content: "delete doc 7" }],
    model: "gpt-4o",
    stream: false,
  });

  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].input.at(-1)!.approve, false);
});
