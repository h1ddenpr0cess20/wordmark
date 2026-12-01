/**
 * MCP approval handling and replay for the Responses API tool loop.
 *
 * @remarks
 * A remote MCP tool whose `require_approval` is `"always"` does not run on its
 * own: the provider ends the response with an `mcp_approval_request` item and
 * waits for the client to answer with an `mcp_approval_response` in the next
 * request. Requests in this app are stateless (the full input is resent each
 * time), so the next request must also carry the MCP items the provider
 * produced — the tool listing, any calls already made, and the approval
 * request itself — or the provider has nothing to match the answer against and
 * the model loses the results of calls that already ran.
 */

import { confirmAction } from "../../utils/dialogs.ts";
import type { Message, ResponseOutputItem } from "../../../types/api.ts";

/** Output item types replayed back into the next request's input. */
const MCP_REPLAY_TYPES = new Set(["mcp_list_tools", "mcp_call", "mcp_approval_request"]);

/** Longest argument preview shown in the approval dialog. */
const ARGUMENT_PREVIEW_LIMIT = 600;

/** A pending approval request lifted from a response's output. */
export interface McpApprovalRequest {
  id: string;
  serverLabel: string;
  name: string;
  arguments: string;
}

/** Decides whether a single MCP call may run. */
export type McpApprovalDecider = (request: McpApprovalRequest) => Promise<boolean>;

const asString = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * Converts the MCP items in a response's output into the shape the Responses
 * API accepts as input, keeping only the fields the input schema defines.
 *
 * @param output - The response's `output` array.
 * @returns Input items to append, in output order.
 */
export function collectMcpReplayItems(output: ResponseOutputItem[] = []): Message[] {
  const items: Message[] = [];
  for (const item of Array.isArray(output) ? output : []) {
    const type = asString(item?.type);
    if (!MCP_REPLAY_TYPES.has(type) || !asString(item.id)) {
      continue;
    }
    const replay: Message = {
      type,
      id: asString(item.id),
      server_label: asString(item.server_label),
    };
    if (type === "mcp_list_tools") {
      replay.tools = Array.isArray(item.tools) ? item.tools : [];
      if (item.error) replay.error = item.error;
    } else {
      replay.name = asString(item.name);
      replay.arguments = typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {});
      if (type === "mcp_call") {
        if (typeof item.output === "string") replay.output = item.output;
        if (item.error) replay.error = item.error;
        if (asString(item.approval_request_id)) replay.approval_request_id = item.approval_request_id;
      }
    }
    items.push(replay);
  }
  return items;
}

/**
 * Lists the approval requests in a response that have not been answered by a
 * call in the same output.
 */
export function collectMcpApprovalRequests(output: ResponseOutputItem[] = []): McpApprovalRequest[] {
  const list = Array.isArray(output) ? output : [];
  const answered = new Set(
    list
      .filter(item => item?.type === "mcp_call" && asString(item.approval_request_id))
      .map(item => asString(item.approval_request_id)),
  );
  return list
    .filter(item => item?.type === "mcp_approval_request" && asString(item.id) && !answered.has(asString(item.id)))
    .map(item => ({
      id: asString(item.id),
      serverLabel: asString(item.server_label),
      name: asString(item.name) || "tool",
      arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
    }));
}

/** Pretty-prints call arguments for the approval dialog, truncated to a readable length. */
function previewArguments(raw: string): string {
  let text = raw;
  try {
    text = JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    /* show the raw string */
  }
  return text.length > ARGUMENT_PREVIEW_LIMIT ? `${text.slice(0, ARGUMENT_PREVIEW_LIMIT)}…` : text;
}

/** Asks the user, through the app dialog, whether an MCP call may run. */
export const askUserToApprove: McpApprovalDecider = request => confirmAction({
  message: `Allow the MCP server "${request.serverLabel || "unknown"}" to run "${request.name}"?`,
  detail: `The model wants to call this tool with these arguments:\n\n${previewArguments(request.arguments)}`,
  confirmLabel: "Allow",
  cancelLabel: "Deny",
});

/**
 * Asks for a decision on each request, one at a time, and builds the matching
 * `mcp_approval_response` input items. A decider that throws counts as a
 * denial, so a failure never lets a call through.
 */
export async function resolveMcpApprovals(
  requests: McpApprovalRequest[],
  decide: McpApprovalDecider = askUserToApprove,
): Promise<Message[]> {
  const responses: Message[] = [];
  for (const request of requests) {
    let approve = false;
    try {
      approve = (await decide(request)) === true;
    } catch (error) {
      console.warn("MCP approval prompt failed; denying the call:", error);
    }
    responses.push({
      type: "mcp_approval_response",
      approval_request_id: request.id,
      approve,
    });
  }
  return responses;
}
