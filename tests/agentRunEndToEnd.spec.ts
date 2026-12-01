import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * Autonomous runs through the real composer, `runTurn`, and run engine, with
 * only the network and streaming reader stubbed: the run's controls have to
 * reach the code that sends, which is the seam the unit tests cannot see.
 */

const dom = new JSDOM(
  `<!DOCTYPE html><body>
    <div id="chat-container">
      <div id="chat-box"></div>
      <div class="input-container">
        <div class="input-wrapper">
          <div class="upload-previews"></div>
          <textarea id="user-input"></textarea>
          <button id="send-button"></button>
        </div>
      </div>
      <select id="model-selector"><option value="gpt-4o" selected>gpt-4o</option></select>
    </div>
  </body>`,
  { url: "https://example.com" },
);
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  localStorage: dom.window.localStorage,
  requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
  Node: dom.window.Node,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  getComputedStyle: dom.window.getComputedStyle,
});

function mockModule(rel: string, namedExports: Record<string, unknown>): void {
  mock.module(new URL(rel, import.meta.url).href, { namedExports });
}

/** Request bodies seen by the transport, in order. */
const bodies: Array<{ input: Array<{ role?: string; type?: string; content?: unknown }> }> = [];
/** The assistant text each finished turn committed to the transcript. */
const finalized: string[] = [];
/** Runs while the first response is "streaming", standing in for the user typing. */
let whileStreaming: () => void = () => {};
let responseIndex = 0;

/** What each successive response should be; set per test. */
let responses: Array<{ output: unknown[]; output_text: string }> = [];

function nextResponse() {
  const response = responses[responseIndex] ?? { output: [], output_text: "done" };
  responseIndex += 1;
  return response;
}

let failNextRequest = false;

mockModule("../src/ts/services/api/requestTransport.ts", {
  buildHeaders: () => ({}),
  executeStreamingRequest: async (body: unknown) => {
    bodies.push(body as { input: [] });
    if (failNextRequest) {
      failNextRequest = false;
      throw new Error("503 Service Unavailable");
    }
    return {};
  },
  executeNonStreamingRequest: async (body: unknown) => {
    bodies.push(body as { input: [] });
    return nextResponse();
  },
});
mockModule("../src/ts/services/streaming.ts", {
  ensureImagesHaveMessageIds: () => {},
  handleStreamedResponse: async () => {
    whileStreaming();
    const response = nextResponse();
    return { response, outputText: response.output_text, reasoningText: "" };
  },
});
mockModule("../src/ts/services/history/persistence.ts", {
  saveCurrentConversation: () => {},
  renameConversation: () => {},
  startNewConversation: () => {},
  loadConversation: () => {},
});
mockModule("../src/ts/services/history/state.ts", { updateBrowserHistory: () => {} });
mockModule("../src/ts/components/compaction.ts", {
  maybeAutoCompactHistory: async () => {},
  refreshHistoryMeter: () => {},
  isAutoCompactEnabled: () => true,
  setAutoCompactEnabled: () => {},
});
mockModule("../src/ts/services/streaming/messageLifecycle.ts", {
  finalizeStreamedResponse: (_element: unknown, content: { content?: string }) => {
    finalized.push(content?.content ?? "");
    state.conversationHistory.push({ role: "assistant", content: content?.content ?? "" });
  },
  removeLoadingIndicator: () => {},
  updateFinalMessage: () => {},
  updateMessageContent: () => {},
  handleInvalidResponse: () => {},
});

const answers = (text: string) => ({ output: [], output_text: text });

const { config } = await import("../src/config/config.ts");
config.defaultService = "openai";
config.services.openai.apiKey = "test-key";
dom.window.localStorage.setItem("agentModeEnabled", "true");
dom.window.localStorage.setItem("agentMaxTurns", "5");

const { state, elements } = await import("../src/ts/init/state.ts");
const { clearPromptQueue, enqueuePrompt } = await import("../src/ts/components/promptQueue.ts");
const { sendMessage, flushPromptQueue } = await import("../src/ts/components/interaction.ts");
const { agentRunner } = await import("../src/ts/services/agent/agentRunner.ts");

elements.userInput = dom.window.document.getElementById("user-input") as HTMLTextAreaElement;
elements.sendButton = dom.window.document.getElementById("send-button") as HTMLButtonElement;
elements.chatBox = dom.window.document.getElementById("chat-box") as HTMLElement;
elements.modelSelector = dom.window.document.getElementById("model-selector") as HTMLSelectElement;

/** Lets the microtask- and promise-chained aftermath of a turn finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function reset() {
  agentRunner.reset();
  clearPromptQueue();
  bodies.length = 0;
  finalized.length = 0;
  responseIndex = 0;
  responses = [];
  failNextRequest = false;
  state.conversationHistory = [];
  state.pendingUploads = [];
  state.pendingDocuments = [];
  state.isResponsePending = false;
  state.activeAbortController = null;
  elements.chatBox!.innerHTML = "";
  elements.userInput!.value = "";
  whileStreaming = () => {};
}

/** The text of the last user message in a captured request body. */
function lastUserText(body: { input: Array<{ role?: string; content?: unknown }> }): string {
  const users = body.input.filter(msg => msg.role === "user");
  return String(users[users.length - 1]?.content ?? "");
}

test("resuming a run paused by a failed turn retries that turn", async () => {
  reset();
  failNextRequest = true;
  responses = [answers("Checklist drafted."), answers("DONE|The checklist is written.")];
  elements.userInput!.value = "Draft the launch checklist";

  await sendMessage();
  await settle();

  assert.equal(agentRunner.snapshot()?.status, "paused", "the failed turn pauses the run");
  const requestsBefore = bodies.length;

  agentRunner.resume();
  await settle();

  assert.ok(bodies.length > requestsBefore, "resume must send something");
  assert.equal(lastUserText(bodies[requestsBefore]), "Draft the launch checklist", "it retries the failed turn");
  assert.deepEqual(finalized, ["Checklist drafted."]);
  assert.equal(agentRunner.snapshot()?.status, "done");
});

test("resuming a paused run drains the plan it kept", async () => {
  reset();
  responses = [answers("Part one done."), answers("Part two done."), answers("DONE|All parts done.")];
  elements.userInput!.value = "Write the report in two parts";
  // Pause mid-turn with a step already planned, as if the user hit Pause
  // while the model was working.
  whileStreaming = () => {
    whileStreaming = () => {};
    agentRunner.queueStep("Write part two");
    agentRunner.pause();
  };

  await sendMessage();
  await settle();

  assert.equal(agentRunner.snapshot()?.status, "paused");
  assert.equal(bodies.length, 1, "nothing is sent while paused");

  agentRunner.resume();
  await settle();

  assert.equal(lastUserText(bodies[1]), "Write part two", "the kept step goes out on resume");
  assert.deepEqual(finalized, ["Part one done.", "Part two done."]);
});

test("a queued step drains without touching what the user is typing", async () => {
  reset();
  responses = [answers("Step done."), answers("DONE|ok")];
  agentRunner.start("goal");
  agentRunner.queueStep("Do the next step");
  elements.userInput!.value = "half-typed draft";

  await flushPromptQueue();
  await settle();

  assert.equal(lastUserText(bodies[0]), "Do the next step");
  assert.equal(elements.userInput!.value, "half-typed draft", "the draft must survive the drain");
});

test("a queued user message drains without eating staged attachments", async () => {
  reset();
  responses = [answers("ok")];
  enqueuePrompt("queued question");
  const staged = { filename: "photo.png", dataUrl: "data:image/png;base64,AA==", timestamp: "t" };
  state.pendingUploads = [staged] as unknown as typeof state.pendingUploads;
  elements.userInput!.value = "caption for the photo";

  await flushPromptQueue();
  await settle();

  assert.equal(lastUserText(bodies[0]), "queued question");
  assert.equal(elements.userInput!.value, "caption for the photo");
  assert.deepEqual(state.pendingUploads, [staged], "staged attachments stay staged");
});
