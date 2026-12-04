import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis.window || ({} as Window & typeof globalThis);

const {
  collectMcpApprovalRequests,
  collectMcpReplayItems,
  resolveMcpApprovals,
} = await import('../src/ts/services/api/mcpApprovals.ts');
const { serializeMessagesForRequest } = await import('../src/ts/services/api/messageUtils.ts');

const output = [
  { type: 'reasoning', id: 'rs_1', summary: [] },
  {
    type: 'mcp_list_tools',
    id: 'mcpl_1',
    server_label: 'docs',
    tools: [{ name: 'search', input_schema: {} }],
  },
  {
    type: 'mcp_call',
    id: 'mcp_1',
    server_label: 'docs',
    name: 'search',
    arguments: '{"q":"a"}',
    output: 'found a',
    status: 'completed',
    error: null,
  },
  {
    type: 'mcp_approval_request',
    id: 'mcpr_1',
    server_label: 'docs',
    name: 'delete',
    arguments: '{"id":7}',
  },
];

test('collectMcpApprovalRequests lists unanswered approval requests', () => {
  assert.deepEqual(collectMcpApprovalRequests(output), [
    { id: 'mcpr_1', serverLabel: 'docs', name: 'delete', arguments: '{"id":7}' },
  ]);
});

test('collectMcpApprovalRequests skips requests a call in the same output already answered', () => {
  const answered = [
    ...output,
    { type: 'mcp_call', id: 'mcp_2', server_label: 'docs', name: 'delete', arguments: '{}', approval_request_id: 'mcpr_1' },
  ];
  assert.deepEqual(collectMcpApprovalRequests(answered), []);
});

test('collectMcpReplayItems keeps MCP items with input-schema fields only', () => {
  const items = collectMcpReplayItems(output);
  assert.deepEqual(items.map(item => item.type), ['mcp_list_tools', 'mcp_call', 'mcp_approval_request']);
  const call = items[1];
  assert.equal(call.output, 'found a');
  assert.equal('status' in call, false, 'output-only status is dropped');
  assert.equal('error' in call, false, 'null error is dropped');
  assert.deepEqual(items[0].tools, [{ name: 'search', input_schema: {} }]);
});

test('resolveMcpApprovals answers each request with the decider result', async () => {
  const requests = collectMcpApprovalRequests([
    ...output,
    { type: 'mcp_approval_request', id: 'mcpr_2', server_label: 'docs', name: 'read', arguments: '{}' },
  ]);
  const answers = await resolveMcpApprovals(requests, async request => request.name === 'read');
  assert.deepEqual(answers, [
    { type: 'mcp_approval_response', approval_request_id: 'mcpr_1', approve: false },
    { type: 'mcp_approval_response', approval_request_id: 'mcpr_2', approve: true },
  ]);
});

test('resolveMcpApprovals denies when the decider throws', async () => {
  const answers = await resolveMcpApprovals(collectMcpApprovalRequests(output), async () => {
    throw new Error('dialog failed');
  });
  assert.equal(answers[0].approve, false);
});

test('serializeMessagesForRequest passes MCP replay items and answers through intact', () => {
  const replay = collectMcpReplayItems(output);
  const answer = { type: 'mcp_approval_response', approval_request_id: 'mcpr_1', approve: true };
  const serialized = serializeMessagesForRequest([{ role: 'user', content: 'hi' }, ...replay, answer]);
  assert.deepEqual(serialized.slice(1), [...replay, answer]);
});
