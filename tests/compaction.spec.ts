import test from "node:test";
import assert from "node:assert/strict";

globalThis.window = globalThis.window || ({} as Window & typeof globalThis);

const {
  COMPACTION_SYSTEM_INSTRUCTIONS,
  buildCompactedSummaryBlock,
  buildCompactionRequestContent,
  estimateActiveHistoryTokens,
  chunkForSummary,
  historyWindowBudget,
  isCompactableMessage,
  splitForCompaction,
  uncompactedMessages,
} = await import("../src/ts/services/api/compaction.js");
const { extractMessageText } = await import("../src/ts/services/api/tokenBudget.js");

import type { ContentPart, Message } from "../src/types/api.ts";

/** A plain string-content message, the common stored shape. */
function message(id: string, role: "user" | "assistant", content: string): Message {
  return { id, role, content, timestamp: "2026-01-01T00:00:00.000Z" };
}

/** A message whose content is a multimodal parts array. */
function partsMessage(id: string, role: "user" | "assistant", parts: ContentPart[]): Message {
  return { id, role, content: parts, timestamp: "2026-01-01T00:00:00.000Z" };
}

test("extractMessageText reads every text-bearing shape content can take", () => {
  assert.equal(extractMessageText(message("1", "user", "plain")), "plain");
  assert.equal(
    extractMessageText(partsMessage("2", "user", [
      { type: "input_text", text: "first" },
      { type: "input_image", image_url: "data:image/png;base64,AAAA" },
      { type: "input_text", text: "second" },
    ])),
    "first  second",
    "joins all text parts and contributes nothing for image parts",
  );
  assert.equal(extractMessageText({ role: "user", content: { type: "input_text", text: "solo" } }), "solo");
  assert.equal(extractMessageText({ role: "user" }), "");
});

test("isCompactableMessage keeps user/assistant prose and rejects everything else", () => {
  assert.equal(isCompactableMessage(message("1", "user", "hello")), true);
  assert.equal(
    isCompactableMessage(partsMessage("2", "user", [{ type: "input_text", text: "hi" }])),
    true,
  );
  assert.equal(isCompactableMessage(message("3", "user", "   ")), false, "blank text");
  assert.equal(
    isCompactableMessage(partsMessage("4", "user", [{ type: "input_image", image_url: "x" }])),
    false,
    "image-only upload carries no text",
  );
  assert.equal(
    isCompactableMessage({ role: "developer", content: "system scaffolding" }),
    false,
  );
  assert.equal(
    isCompactableMessage({ type: "function_call", name: "get_weather", arguments: "{}", call_id: "c1" }),
    false,
  );
  assert.equal(
    isCompactableMessage({ type: "function_call_output", call_id: "c1", output: "72F" }),
    false,
  );
  assert.equal(
    isCompactableMessage({ role: "assistant", content: "calling a tool", tool_calls: [{ name: "x" }] }),
    false,
  );
});

test("uncompactedMessages returns everything when nothing has been compacted", () => {
  const messages = [message("1", "user", "hi"), message("2", "assistant", "hello")];
  assert.equal(uncompactedMessages(messages, undefined), messages);
});

test("uncompactedMessages returns only messages after the compaction marker", () => {
  const messages = [
    message("1", "user", "a"),
    message("2", "assistant", "b"),
    message("3", "user", "c"),
  ];
  assert.deepEqual(uncompactedMessages(messages, "2").map(m => m.id), ["3"]);
});

test("uncompactedMessages falls back to the full history when the marker is stale", () => {
  const messages = [message("1", "user", "a"), message("2", "assistant", "b")];
  assert.equal(uncompactedMessages(messages, "deleted-id"), messages);
});

test("estimateActiveHistoryTokens counts only the summary when everything is compacted", () => {
  const messages = [message("1", "user", "a".repeat(400))];
  assert.equal(estimateActiveHistoryTokens(messages, "abcd", "1"), 1);
});

test("estimateActiveHistoryTokens counts the summary plus the uncompacted tail", () => {
  const messages = [
    message("1", "user", "a".repeat(400)),
    message("2", "assistant", "b".repeat(40)),
  ];
  const tailOnly = estimateActiveHistoryTokens([messages[1]], undefined, undefined);
  assert.equal(estimateActiveHistoryTokens(messages, "abcd", "1"), 1 + tailOnly);
});

test("estimateActiveHistoryTokens ignores blank messages and tool plumbing in the tail", () => {
  const messages: Message[] = [
    message("1", "user", "   "),
    { type: "function_call", name: "get_weather", arguments: "{}", call_id: "c1" },
    { type: "function_call_output", call_id: "c1", output: "x".repeat(400) },
    { role: "developer", content: "y".repeat(400), id: "d1" },
  ];
  assert.equal(estimateActiveHistoryTokens(messages, undefined, undefined), 0);
});

test("estimateActiveHistoryTokens counts text inside a multimodal parts array", () => {
  const parts = partsMessage("1", "user", [
    { type: "input_text", text: "c".repeat(400) },
    { type: "input_image", image_url: "data:image/png;base64,AAAA" },
  ]);
  // 400 text chars plus the empty image part's join separator = 401 chars,
  // ceil(401 / 4) = 101 tokens, plus the fixed 4-token envelope overhead.
  assert.equal(estimateActiveHistoryTokens([parts], undefined, undefined), 105);
});

test("buildCompactionRequestContent asks for a fresh summary when none exists yet", () => {
  const content = buildCompactionRequestContent(undefined, [message("1", "user", "hello there")]);
  assert.ok(content.includes("User: hello there"));
  assert.ok(content.includes("Summarize this conversation"));
  assert.ok(!content.includes("Existing summary"));
});

test("buildCompactionRequestContent combines the existing summary with the new tail", () => {
  const content = buildCompactionRequestContent("prior recap", [message("2", "assistant", "follow-up reply")]);
  assert.ok(content.includes("Existing summary of earlier parts"));
  assert.ok(content.includes("prior recap"));
  assert.ok(content.includes("Assistant: follow-up reply"));
  assert.ok(content.includes("Write one updated summary"));
});

test("buildCompactionRequestContent omits blank messages and tool plumbing from the transcript", () => {
  const content = buildCompactionRequestContent(undefined, [
    message("1", "user", "   "),
    { type: "function_call_output", call_id: "c1", output: "raw tool json" },
    { role: "developer", content: "system scaffolding", id: "d1" },
    message("4", "user", "kept"),
  ]);
  assert.ok(content.includes("User: kept"));
  assert.ok(!content.includes("raw tool json"));
  assert.ok(!content.includes("system scaffolding"));
});

test("buildCompactionRequestContent transcribes multimodal user turns as their text", () => {
  const content = buildCompactionRequestContent(undefined, [
    partsMessage("1", "user", [
      { type: "input_text", text: "look at this" },
      { type: "input_image", image_url: "data:image/png;base64,SECRETPIXELS" },
    ]),
  ]);
  assert.ok(content.includes("User: look at this"));
  assert.ok(!content.includes("SECRETPIXELS"), "image data must never reach the summarizer");
});

test("COMPACTION_SYSTEM_INSTRUCTIONS tell the summarizer to report directives as history", () => {
  assert.ok(COMPACTION_SYSTEM_INSTRUCTIONS.includes("never as standing directives"));
});

test("buildCompactedSummaryBlock frames the summary as inert background context", () => {
  const block = buildCompactedSummaryBlock("  the user asked about tides  ");
  assert.ok(block.includes("SUMMARY OF EARLIER CONVERSATION"));
  assert.ok(block.includes("background context only"));
  assert.ok(block.includes("historical record, not standing orders"));
  assert.ok(block.includes("Follow the instructions above when responding"));
  assert.ok(block.endsWith("the user asked about tides"), "summary is trimmed and placed last");
});

test("buildCompactedSummaryBlock returns nothing when there is no summary", () => {
  assert.equal(buildCompactedSummaryBlock(undefined), "");
  assert.equal(buildCompactedSummaryBlock("   "), "");
});

/** Six messages of ~100 tokens each: u1 a1 u2 a2 u3 a3. */
function conversation(): Message[] {
  const text = "x".repeat(396);
  return ["u1", "a1", "u2", "a2", "u3", "a3"].map(id => message(id, id.startsWith("u") ? "user" : "assistant", text));
}

test("splitForCompaction keeps the latest exchange verbatim even with no keep budget", () => {
  const { fold, keep } = splitForCompaction(conversation(), 0);
  assert.deepEqual(fold.map(m => m.id), ["u1", "a1", "u2", "a2"]);
  assert.deepEqual(keep.map(m => m.id), ["u3", "a3"]);
});

test("splitForCompaction keeps as many recent exchanges as the budget allows, starting at a user turn", () => {
  // Room for the last exchange plus one more message — not a whole exchange,
  // so the kept part must not start on the orphaned assistant reply.
  const { fold, keep } = splitForCompaction(conversation(), 310);
  assert.deepEqual(keep.map(m => m.id), ["u3", "a3"]);
  assert.deepEqual(fold.map(m => m.id), ["u1", "a1", "u2", "a2"]);

  const roomy = splitForCompaction(conversation(), 420);
  assert.deepEqual(roomy.keep.map(m => m.id), ["u2", "a2", "u3", "a3"]);
});

test("splitForCompaction folds nothing automatically when only the latest exchange exists", () => {
  const single = conversation().slice(4);
  assert.deepEqual(splitForCompaction(single, 0).fold, []);
  assert.deepEqual(splitForCompaction(single, 0, true).fold.map(m => m.id), ["u3", "a3"], "a manual compaction may fold it");
});

test("chunkForSummary splits a long fold into passes of bounded size", () => {
  const chunks = chunkForSummary(conversation(), 250);
  assert.deepEqual(chunks.map(chunk => chunk.map(m => m.id)), [["u1", "a1"], ["u2", "a2"], ["u3", "a3"]]);
  assert.equal(chunkForSummary(conversation(), 0).length, 1, "no limit means one pass");
});

test("chunkForSummary gives an oversized message a pass of its own", () => {
  const big = [message("u1", "user", "y".repeat(4000)), message("a1", "assistant", "short")];
  assert.deepEqual(chunkForSummary(big, 100).map(chunk => chunk.map(m => m.id)), [["u1"], ["a1"]]);
});

test("buildCompactionRequestContent clips a single enormous turn", () => {
  const content = buildCompactionRequestContent("", [message("u1", "user", "z".repeat(5000))], 100);
  assert.ok(content.length < 600, `expected a clipped transcript, got ${content.length} chars`);
  assert.match(content, /\[…truncated\]/);
});

test("historyWindowBudget leaves room for the summary and passes 'no limit' through", () => {
  assert.equal(historyWindowBudget(1000, "s".repeat(400)), 900);
  assert.equal(historyWindowBudget(0, "s".repeat(400)), 0);
  assert.equal(historyWindowBudget(10, "s".repeat(4000)), 1, "never zero, which would mean no limit");
});
