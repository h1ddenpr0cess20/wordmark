import test, { mock } from "node:test";
import assert from "node:assert/strict";

/**
 * The compaction run itself: what gets folded, in how many passes, and what is
 * kept when a pass fails. The model call and persistence are stubbed; the
 * splitting, chunking, and state updates are real.
 */

let budget = 4000;
let failOnPass = 0;
const prompts: string[] = [];
const infos: string[] = [];
const errors: string[] = [];

const fakeState: Record<string, unknown> = {
  conversationHistory: [],
  compactedSummary: undefined,
  compactedThroughId: undefined,
  isResponsePending: false,
  partyMode: false,
};

function mockModule(rel: string, namedExports: Record<string, unknown>): void {
  mock.module(new URL(rel, import.meta.url).href, { namedExports });
}

mockModule("../src/ts/init/state.ts", { state: fakeState, elements: {} });
mockModule("../src/ts/utils/notifications.ts", {
  showInfo: (m: string) => { infos.push(m); },
  showError: (m: string) => { errors.push(m); },
});
mockModule("../src/ts/init/modelSettings.ts", { getHistoryTokenBudget: () => budget });
mockModule("../src/ts/services/api/requestClient.ts", { buildRequestBody: (opts: unknown) => opts });
mockModule("../src/ts/services/api/clientConfig.ts", { getActiveModel: () => "fake-model" });
mockModule("../src/ts/services/history/persistence.ts", { saveCurrentConversation: () => {} });
mockModule("../src/ts/services/api/requestTransport.ts", {
  executeNonStreamingRequest: async (body: { inputMessages: { content: string }[] }) => {
    prompts.push(body.inputMessages[0].content);
    if (failOnPass === prompts.length) {
      throw new Error("network down");
    }
    return { summary: `summary ${prompts.length}` };
  },
});
mockModule("../src/ts/services/api/responseNormalization.ts", {
  extractOutputText: (response: { summary?: string }) => response.summary || "",
});
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (key: string) => (key === "autoCompactHistory" ? "true" : null),
  setItem: () => {},
};

const { compactConversationHistory, maybeAutoCompactHistory } = await import("../src/ts/components/compaction.ts");

/** Alternating user/assistant messages of about `tokens` tokens each. */
function history(count: number, tokens: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `m${i + 1}`,
    role: i % 2 === 0 ? "user" : "assistant",
    content: `${i + 1}:`.padEnd(tokens * 4 - 4, "x"),
  }));
}

function reset(messages: unknown[]) {
  fakeState.conversationHistory = messages;
  fakeState.compactedSummary = undefined;
  fakeState.compactedThroughId = undefined;
  prompts.length = 0;
  infos.length = 0;
  errors.length = 0;
  failOnPass = 0;
}

test("compaction keeps the latest exchange out of the summary", async () => {
  budget = 4000;
  reset(history(6, 100));

  const result = await compactConversationHistory();

  assert.equal(prompts.length, 1);
  assert.equal(fakeState.compactedThroughId, "m4", "the marker stops before the latest exchange");
  assert.ok(!prompts[0].includes("5:"), "the latest question is not folded");
  assert.equal(result?.summary, "summary 1");
});

test("a fold too big for one request is summarized in several passes", async () => {
  budget = 4000; // one pass reads at most 2048 tokens
  reset(history(8, 1500));

  await compactConversationHistory();

  assert.equal(prompts.length, 6, "each 1500-token turn before the latest exchange gets its own pass");
  assert.match(prompts[1], /Existing summary[\s\S]*summary 1/, "each pass builds on the last");
  assert.equal(fakeState.compactedSummary, "summary 6");
  assert.equal(fakeState.compactedThroughId, "m6");
});

test("a pass that fails keeps what the earlier passes folded", async () => {
  budget = 4000;
  reset(history(8, 1500));
  failOnPass = 3;

  await compactConversationHistory();

  assert.equal(fakeState.compactedSummary, "summary 2");
  assert.equal(fakeState.compactedThroughId, "m2", "the marker covers exactly what was summarized");
  assert.equal(errors.length, 1);
});

test("auto-compaction fires before the budget is exceeded, not after", async () => {
  budget = 1000;
  reset(history(9, 100)); // ~936 tokens: under the budget, over 85% of it

  await maybeAutoCompactHistory();

  assert.equal(prompts.length, 1);
});

test("auto-compaction leaves a lone exchange alone however large it is", async () => {
  budget = 1000;
  reset(history(2, 600));

  await maybeAutoCompactHistory();

  assert.equal(prompts.length, 0, "folding the only exchange would summarize every turn as it arrives");
  assert.equal(infos.length, 0, "and it stays quiet about it");
});
