/**
 * Network layer for the Responses API.
 */

import { state } from "../../init/state.ts";
import { logVerbose } from "../../utils/logger.ts";
import {
  DEFAULT_VERBOSITY,
  DEFAULT_REASONING_EFFORT,
  getActiveModel,
  getActiveServiceKey,
  supportsReasoningEffort,
} from "./clientConfig.ts";
import { executeStreamingRequest, executeNonStreamingRequest } from "./requestTransport.ts";
import {
  collectFunctionCalls,
  serializeMessagesForRequest,
} from "./messageUtils.ts";
import { buildDeveloperMessage } from "./instructions.ts";
import { stripSkillToolMessages } from "../skills/skills.ts";
import { windowMessagesByTokenBudget } from "./tokenBudget.ts";
import {
  serviceSupportsReasoning,
  supportsResponseIncludeFields,
  requiresTypedAssistantMessages,
  supportsResponseStorage,
  usesServerManagedTools,
  instructionMessageRole,
} from "../providers.ts";
import { extractOutputText, extractReasoningText } from "./responseNormalization.ts";
import {
  getBridgedMcpHandler,
  getEnabledToolDefinitions,
  isClientSideToolType,
  prepareMcpTools,
  refreshMcpAvailability,
  supportsClientSideTools,
  TOOL_HANDLERS,
} from "./toolManager.ts";
import { applyVectorStoreIds } from "./vectorStoreTools.ts";
import { isImageGenerationToolName } from "./staticTools.ts";
import { toolImplementations } from "../toolImplementations.ts";
import { handleStreamedResponse } from "../streaming.ts";
import { executeToolCalls, type ActionableCall } from "./toolCallExecution.ts";
import { collectMcpApprovalRequests, collectMcpReplayItems, resolveMcpApprovals } from "./mcpApprovals.ts";
import { showImageWaitSpinnerById, hideImageWaitSpinnerById } from "../../components/ui/imageWaitSpinner.ts";
import type {
  BuildRequestOptions,
  CollectedFunctionCall,
  Message,
  ResponseObject,
  RunTurnOptions,
  RunTurnResult,
} from "../../../types/api.ts";
import type { ToolDefinition } from "../../../types/tools.ts";

const DEFAULT_INCLUDE_FIELDS = [
  "code_interpreter_call.outputs",
  "web_search_call.action.sources",
];

/**
 * Constructs a Responses API request payload from a turn's options, applying
 * provider-specific shaping: include fields, response storage/chaining,
 * reasoning config, and dropping the `text` block for server-managed tool
 * calls.
 *
 * @param options - The turn's request inputs.
 * @param options.inputMessages - Conversation messages serialized into `input`.
 * @param options.instructions - Optional developer/system instructions block.
 * @param options.tools - Tool definitions to advertise; omitted when empty.
 * @param options.model - Target model; defaults to the active model.
 * @param options.verbosity - Text verbosity; defaults to `DEFAULT_VERBOSITY`.
 * @param options.reasoningEffort - Reasoning effort; applied only when the
 *   model and service support reasoning.
 * @param options.stream - Whether to request a streamed response.
 * @param options.previousResponseId - Prior response id for multi-turn chaining.
 * @param options.temperature - Sampling temperature; included only when finite.
 * @param options.maxOutputTokens - Output-token cap; included only when finite.
 * @param options.suppressReasoning - Omit the reasoning block even on a model
 *   that supports it, for side requests where reasoning tokens would eat the
 *   output budget and leave the response empty.
 * @param options.trackLastUsed - Whether to record the model/service as the
 *   last used ones; defaults to `true`. Side requests should pass `false`.
 * @returns The JSON-serializable request body.
 */
export function buildRequestBody({
  inputMessages,
  instructions,
  tools,
  model,
  verbosity,
  reasoningEffort,
  stream,
  previousResponseId,
  temperature,
  maxOutputTokens,
  suppressReasoning,
  trackLastUsed = true,
}: BuildRequestOptions): Record<string, unknown> {
  const targetModel = model || getActiveModel();
  const allowReasoning = !suppressReasoning && supportsReasoningEffort(targetModel);
  const serviceKey = getActiveServiceKey();
  // Side requests (e.g. history compaction) are not the user's turn, so they
  // must not overwrite the model/service the transcript attributes replies to.
  if (trackLastUsed) {
    state.lastUsedModel = targetModel;
    state.lastUsedService = serviceKey;
  }
  const payload: Record<string, unknown> = {
    model: targetModel,
    text: {
      format: { type: "text" },
      verbosity: verbosity || DEFAULT_VERBOSITY,
    },
    input: requiresTypedAssistantMessages(serviceKey)
      ? serializeMessagesForRequest(inputMessages).map(item => (
        item.role === "assistant" && !item.type ? { ...item, type: "message" } : item
      ))
      : serializeMessagesForRequest(inputMessages),
    store: supportsResponseStorage(serviceKey),
  };
  if (supportsResponseIncludeFields(serviceKey)) {
    payload.include = [...DEFAULT_INCLUDE_FIELDS];
  }
  if (allowReasoning && serviceSupportsReasoning(serviceKey)) {
    payload.reasoning = {
      effort: reasoningEffort || DEFAULT_REASONING_EFFORT,
      summary: "auto",
    };
  }
  if (instructions) {
    payload.instructions = instructions;
  }
  if (Array.isArray(tools) && tools.length > 0) {
    payload.tools = tools;
  }
  if (stream) {
    payload.stream = true;
  }
  if (previousResponseId && supportsResponseStorage(serviceKey)) {
    payload.previous_response_id = previousResponseId;
  }
  if (typeof temperature === "number" && Number.isFinite(temperature)) {
    payload.temperature = temperature;
  }
  if (typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens)) {
    payload.max_output_tokens = maxOutputTokens;
  }
  if (usesServerManagedTools(serviceKey) && payload.text) {
    const usesServerSideTools = Array.isArray(tools) && tools.some((tool: ToolDefinition) => {
      if (!tool || typeof tool !== "object") {
        return false;
      }
      const type = typeof tool.type === "string" ? tool.type.toLowerCase() : "";
      return type === "web_search" || type === "x_search" || type === "code_interpreter" || type === "mcp";
    });
    if (usesServerSideTools) {
      delete payload.text;
    }
  }
  return payload;
}

/**
 * Finds the previous response a turn should chain onto with
 * `previous_response_id`, if any.
 *
 * @remarks
 * Only the most recent assistant reply is considered, and only when it
 * produced images: chaining is how the model keeps working on an image it just
 * generated (the stored response holds the image; the transcript holds only a
 * placeholder). The reply must come from the provider now in use — a response
 * id means nothing to another provider — and the provider must store
 * responses. Replies recorded before the service was tracked are assumed to be
 * OpenAI's, the only provider that generated images server-side then.
 *
 * @returns The response id and the reply's index in `messages`, or `null`.
 */
function findChainableResponse(
  messages: Message[],
  serviceKey: string,
): { responseId: string; index: number } | null {
  if (!supportsResponseStorage(serviceKey)) {
    return null;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (!candidate || candidate.role !== "assistant" || !candidate.responseId) {
      continue;
    }
    if (!candidate.hasImages) {
      return null;
    }
    const recordedService = typeof candidate.service === "string" ? candidate.service : "openai";
    return recordedService === serviceKey ? { responseId: candidate.responseId, index: i } : null;
  }
  return null;
}

/**
 * Runs one conversation turn end to end: windows the history to the token
 * budget, prepends the developer/system message, resolves enabled tools and
 * vector stores, then drives the multi-turn tool-execution loop (streaming or
 * non-streaming) until a final response is produced.
 *
 * @returns `{ response, outputText, reasoningText }` for the completed turn.
 */
export async function runTurn({
  inputMessages,
  instructions,
  model,
  verbosity,
  reasoningEffort,
  stream = true,
  loadingId,
  abortController,
  vectorStoreId,
  historyTokenBudget = 0,
  systemOverride,
  allowedTools,
  temperature,
  interjections,
}: RunTurnOptions): Promise<RunTurnResult> {
  const baseMessages = stripSkillToolMessages(
    Array.isArray(inputMessages)
      ? inputMessages.filter(msg => msg && msg.role !== "developer" && msg.role !== "system")
      : [],
  );
  const serviceKey = getActiveServiceKey();
  const resolvedModel = model || getActiveModel();
  const chain = findChainableResponse(baseMessages, serviceKey);
  let previousResponseId = chain ? chain.responseId : null;
  const developerContent = typeof systemOverride === "string" ? systemOverride : buildDeveloperMessage();

  /**
   * The request's opening messages: the developer message plus the windowed
   * history. A chained request carries only what came after the chained
   * response, because the provider replays everything that response saw.
   */
  const buildOpeningMessages = (chained: boolean): Message[] => {
    const history = chained && chain ? baseMessages.slice(chain.index + 1) : baseMessages;
    const opening = serializeMessagesForRequest(windowMessagesByTokenBudget(history, historyTokenBudget));
    if (developerContent) {
      opening.unshift({
        role: instructionMessageRole(serviceKey),
        content: developerContent,
        id: "developer-message",
      });
    }
    return opening;
  };
  const workingMessages = buildOpeningMessages(Boolean(previousResponseId));
  let openingLength = workingMessages.length;
  await refreshMcpAvailability(true);
  await prepareMcpTools(serviceKey, allowedTools);
  let enabledTools = getEnabledToolDefinitions(serviceKey, resolvedModel, allowedTools);
  const clientSideToolsSupported = supportsClientSideTools(serviceKey, resolvedModel);

  enabledTools = applyVectorStoreIds(enabledTools, vectorStoreId);
  let aggregateText = "";
  let aggregateReasoning = "";

  const MAX_TOOL_CALL_ITERATIONS = 20;
  let toolCallIteration = 0;

  // Counted apart from tool calls: an interruption is the user's doing, and
  // spending the tool budget on it would let a few corrections cut a turn's
  // actual work short. Its own ceiling still bounds the loop.
  const MAX_INTERJECTION_ROUNDS = 20;
  let interjectionRounds = 0;

  /**
   * Moves whatever the user has queued into the request, oldest first.
   *
   * @returns Whether anything was taken; a `true` also means the channel has
   * been rearmed, so the next request starts from an unaborted signal.
   */
  const takeInterjections = (): boolean => {
    if (!interjections) {
      return false;
    }
    const waiting = interjections.take();
    if (!Array.isArray(waiting) || waiting.length === 0) {
      return false;
    }
    workingMessages.push(...serializeMessagesForRequest(waiting));
    return true;
  };

  while (true) {
    if (toolCallIteration > MAX_TOOL_CALL_ITERATIONS) {
      throw new Error(`Tool call loop exceeded maximum of ${MAX_TOOL_CALL_ITERATIONS} iterations`);
    }
    if (interjectionRounds > MAX_INTERJECTION_ROUNDS) {
      throw new Error(`Interjection loop exceeded maximum of ${MAX_INTERJECTION_ROUNDS} rounds`);
    }

    // Something queued while the last tool ran leaves the channel already
    // aborted. Taking it here rearms the channel, so the request below is never
    // sent under a signal that is spent before it starts.
    if (interjections?.pending()) {
      takeInterjections();
    }

    const body = buildRequestBody({
      inputMessages: workingMessages,
      instructions: typeof instructions === "string" && instructions.trim() ? instructions : undefined,
      tools: enabledTools,
      model: resolvedModel,
      verbosity,
      reasoningEffort,
      stream,
      previousResponseId,
      temperature,
    });

    let responsePayload: ResponseObject | null = null;
    let streamedText = "";
    let streamedReasoning = "";

    // Either the user's stop or an interruption ends the request; only the
    // first ends the turn, so they travel as one signal but are told apart
    // afterwards by which source fired.
    const request = linkedAbortController(abortController?.signal, interjections?.signal);

    try {
      if (stream) {
        const streamResponse = await executeStreamingRequest(body, request.controller);
        const result = await handleStreamedResponse(streamResponse, loadingId || "");
        responsePayload = result.response;
        streamedText = result.outputText || "";
        streamedReasoning = result.reasoningText || "";
      } else {
        responsePayload = await executeNonStreamingRequest(body, request.controller);
        streamedText = extractOutputText(responsePayload);
        streamedReasoning = extractReasoningText(responsePayload);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      // A stored response expires (or was made under another key). Nothing
      // has been sent yet that depends on it, so the turn starts over with
      // the full history instead of failing.
      if (previousResponseId && toolCallIteration === 0 && /previous[ _]response/i.test(message)) {
        logVerbose(`Chained response ${previousResponseId} unavailable; resending full history.`);
        previousResponseId = null;
        const extra = workingMessages.slice(openingLength);
        const opening = buildOpeningMessages(false);
        workingMessages.splice(0, workingMessages.length, ...opening, ...extra);
        openingLength = opening.length;
        continue;
      }
      const shouldRetryWithoutClientSideTools = clientSideToolsSupported === false
        && Array.isArray(enabledTools)
        && enabledTools.some((tool: ToolDefinition) => isClientSideToolType(tool?.type))
        && message.includes("Client side tool is not supported for multi-agent models");
      if (shouldRetryWithoutClientSideTools) {
        enabledTools = enabledTools.filter((tool: ToolDefinition) => !isClientSideToolType(tool?.type));
        if (state.verboseLogging) {
          console.warn(`Retrying xAI request for '${resolvedModel}' without client-side tools.`);
        }
        continue;
      }
      // An interruption that lands before the first byte aborts the fetch
      // itself. There is nothing to keep, but it is still not a failure — the
      // turn carries on below with the message that caused it.
      const interrupted = error instanceof Error
        && error.name === "AbortError"
        && interjections?.pending()
        && !state.shouldStopGeneration
        && !abortController?.signal.aborted;
      if (!interrupted) {
        throw error;
      }
    } finally {
      request.release();
    }

    if (streamedText) {
      if (aggregateText) aggregateText += "\n\n";
      aggregateText += streamedText;
    }
    if (streamedReasoning) {
      if (aggregateReasoning) aggregateReasoning += "\n\n";
      aggregateReasoning += streamedReasoning;
    }

    const wasStopped = (abortController && abortController.signal && abortController.signal.aborted)
      || state.shouldStopGeneration;

    if (wasStopped) {
      return {
        response: responsePayload,
        outputText: aggregateText,
        reasoningText: aggregateReasoning,
        stopped: true,
      };
    }

    // Cut short to let the user in. What had already streamed is kept twice
    // over: in the aggregate that becomes the finished message, and as an
    // assistant turn in the request, so the model picks up from its own words
    // rather than starting the answer again. Tool calls made earlier in the
    // turn are still in `workingMessages` and travel with it.
    if (interjections?.pending()) {
      interjectionRounds += 1;
      if (streamedText.trim()) {
        workingMessages.push({ role: "assistant", content: streamedText });
      }
      takeInterjections();
      continue;
    }

    if (!responsePayload) {
      throw new Error("Responses API did not return a final payload.");
    }

    const rawCalls = collectFunctionCalls(responsePayload.output || []);
    const actionableCalls: ActionableCall[] = rawCalls
      .map((call: CollectedFunctionCall): ActionableCall | null => {
        const handler = TOOL_HANDLERS[call.name] || toolImplementations[call.name] || getBridgedMcpHandler(call.name);
        if (!handler) {
          logVerbose(`Skipping server-managed tool call '${call.name || "<unknown>"}'`);
          return null;
        }
        return { ...call, handler };
      })
      .filter((call): call is ActionableCall => call !== null);

    const mcpApprovalRequests = collectMcpApprovalRequests(responsePayload.output || []);

    if (!actionableCalls.length && !mcpApprovalRequests.length) {
      return {
        response: responsePayload,
        outputText: (aggregateText || streamedText || extractOutputText(responsePayload)),
        reasoningText: (aggregateReasoning || streamedReasoning || ""),
      };
    }

    // The next request is stateless, so the MCP work this response did (tool
    // listings, finished calls, pending approval requests) travels with it.
    // xAI runs its MCP calls to completion server-side and does not accept them
    // back as input.
    if (!usesServerManagedTools(serviceKey)) {
      workingMessages.push(...collectMcpReplayItems(responsePayload.output || []));
    }
    if (mcpApprovalRequests.length) {
      workingMessages.push(...await resolveMcpApprovals(mcpApprovalRequests));
      if (abortController?.signal.aborted || state.shouldStopGeneration) {
        return {
          response: responsePayload,
          outputText: aggregateText,
          reasoningText: aggregateReasoning,
          stopped: true,
        };
      }
    }

    const awaitingImage = actionableCalls.some(call => isImageGenerationToolName(call.name));
    if (awaitingImage) {
      showImageWaitSpinnerById(loadingId || "");
    }
    try {
      await executeToolCalls(actionableCalls, workingMessages, serviceKey);
    } finally {
      if (awaitingImage) {
        hideImageWaitSpinnerById(loadingId || "");
      }
    }

    // A tool boundary takes new input for free: the turn is between requests
    // anyway, so anything queued goes in behind the tool results with nothing
    // interrupted and nothing spent.
    takeInterjections();
    toolCallIteration += 1;
  }
}

/**
 * A controller that fires when any of `sources` fires.
 *
 * @remarks
 * A request takes one signal, but two things can end it: the user's stop and an
 * interruption. `release` unhooks the listeners once the request settles, so a
 * stop controller that outlives many iterations does not collect one apiece.
 */
function linkedAbortController(...sources: Array<AbortSignal | null | undefined>) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const linked = sources.filter((signal): signal is AbortSignal => Boolean(signal));
  for (const signal of linked) {
    if (signal.aborted) {
      controller.abort();
      continue;
    }
    signal.addEventListener("abort", abort);
  }
  return {
    controller,
    release: () => linked.forEach(signal => signal.removeEventListener("abort", abort)),
  };
}
