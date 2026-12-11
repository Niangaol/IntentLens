import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createMcpHandler } from '../src/mcp.mjs';
import { tempDir } from './helpers.mjs';

test('mcp：支持 initialize、tools/list、tools/call（含脱敏）与 resources/read', async (t) => {
  const dir = tempDir('mcp');
  const now = Date.now();
  const handler = createMcpHandler({
    root: dir,
    configPath: path.join(dir, 'config.json'),
    env: { IL_DATA_DIR: path.join(dir, 'data') },
    now: () => now,
  });
  t.after(() => handler.close());

  handler.store.insertEvents([{
    id: 'evt_mcp_1', app: 'shunshou', session: 'web', source: 'data', kind: 'data.create',
    domain: 'ledger', target: '联系 13912345678 买咖啡', actor: 'app', occurredAt: now - 60000,
    payload: { note: '私密笔记', amountCents: 2200 }, dedupeKey: null, schemaVersion: 1,
  }]);
  handler.store.insertCandidate({
    id: 'cand_mcp_1', analysisId: 'ana_1', windowId: null, intent: 'ledger.capture_plan',
    label: '想补记账', rawConfidence: 0.72, confidence: 0.72, rationale: '记了咖啡',
    evidence: ['evt_mcp_1'], suggestedAction: { type: 'navigate', label: '去记账', target: 'ledger' },
    fingerprint: 'fp_mcp', status: 'new', feedback: null,
    createdAt: now - 30000, updatedAt: now - 30000, expiresAt: now + 100000,
  });

  const init = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal(init.result.serverInfo.name, 'intent-lens');

  const tools = await handler.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(tools.result.tools.length, 6);

  const evCall = await handler.handleMessage({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'intentlens_recent_events', arguments: { hours: 6 } },
  });
  const evData = JSON.parse(evCall.result.content[0].text);
  assert.equal(evData.redacted, true);
  assert.ok(evData.events[0].target.includes('[[PHONE:'));
  assert.equal(evData.events[0].payload.note, undefined);

  const fbCall = await handler.handleMessage({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'intentlens_submit_feedback', arguments: { candidateId: 'cand_mcp_1', verdict: 'useful' } },
  });
  assert.equal(JSON.parse(fbCall.result.content[0].text).candidate.status, 'accepted');

  const resList = await handler.handleMessage({ jsonrpc: '2.0', id: 5, method: 'resources/list' });
  assert.equal(resList.result.resources.length, 2);

  const summary = await handler.handleMessage({
    jsonrpc: '2.0', id: 6, method: 'resources/read',
    params: { uri: 'intentlens://summary/today' },
  });
  assert.match(summary.result.contents[0].text, /想补记账/);
});
