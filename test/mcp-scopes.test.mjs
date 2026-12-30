import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import mcp from '../netlify/functions/mcp.mjs';
import { actions } from '../netlify/functions/lib/actions.mjs';

const key = 'mcp-client-key-at-least-sixteen';
const reportsOnly = 'scoped-reports-token-0123456789';
const sha = value => createHash('sha256').update(value).digest('hex');
const env = { MCP_KEY: key, MCP_MAIL_TOKEN: 'read', MCP_MAIL_DRAFT_TOKEN: 'draft', DATA_MODE: 'sample',
  MCP_TOKENS: JSON.stringify([{ name: 'reports', sha256: sha(reportsOnly), scopes: ['report:read'] }]) };
const rpc = (token, method, params, over = env) => mcp(new Request('https://ops.example/mcp', {
  method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
}), { env: over, fetchImpl: async () => Response.json({ status: 'draft_saved' }) }).then(r => r.json().then(body => ({ status: r.status, body })));

test('main key keeps every tool; a scoped token sees and calls only its scope', async () => {
  assert.equal((await rpc(key, 'tools/list')).body.result.tools.length, 14); // seven plus whoami, the four memory tools and the two settings tools
  const scoped = await rpc(reportsOnly, 'tools/list');
  assert.deepEqual(scoped.body.result.tools.map(tool => tool.name), ['a2z_operating_report', 'metric_history', 'whoami']);
  const report = await rpc(reportsOnly, 'tools/call', { name: 'a2z_operating_report', arguments: { preset: 'mtd' } });
  assert.equal(report.body.result.structuredContent.mode, 'sample');
  const draft = await rpc(reportsOnly, 'tools/call', { name: 'a2z_mail_create_draft', arguments: { id: '2469fce3-ae54-4d08-bd4c-618f4828ea13', body: 'x' } });
  assert.equal(draft.body.error.message, 'Unknown tool');
  assert.equal((await rpc('not-a-known-token-0123456789', 'tools/list')).status, 401);
});

test('broken MCP_TOKENS never locks out the main key', async () => {
  const broken = { ...env, MCP_TOKENS: '{not json' };
  assert.equal((await rpc(key, 'tools/list', undefined, broken)).status, 200);
  assert.equal((await rpc(reportsOnly, 'tools/list', undefined, broken)).status, 401);
});

test('every action has a scope, a risk level and a run function; MCP writes have explicit gates', () => {
  for (const entry of actions) {
    // owner:admin is not a token scope: those tools are owner-only (DONUT_KEY) and hidden from every other caller.
    // whoami has scope null: any valid token may call it, and it returns only the caller's own identity.
    assert.ok(['report:read', 'mail:read', 'mail:draft', 'mail:flags', 'desk:read', 'desk:write', 'core:read', 'ops:read', 'ops:slack:read', 'ops:conv:read', 'ops:slack:write', 'ops:sms:write', 'ops:dispatch:write', 'ops:contract:read', 'memory:read', 'ops:contacts:read', 'ops:tasks:read', 'ops:tasks:write', 'ops:call:write', 'ops:conv:write', ...(entry.ownerOnly ? ['owner:admin'] : []), ...(entry.name === 'whoami' ? [null] : [])].includes(entry.scope), entry.name);
    assert.ok(['read', 'draft', 'write'].includes(entry.risk), entry.name);
    assert.equal(typeof entry.run, 'function');
    // Writes reach MCP only as the Jose preview and confirm pair, which is off unless MCP_DESK_WRITE=on and never reaches JARVIS.
    // jose_ai_bid starts an AI draft that waits in the Desk. Putting it in a proposal still takes the preview and confirm pair.
    if (entry.risk === 'write' && entry.mcp) assert.ok(['a2z_mail_set_read', 'jose_ai_bid', 'slack_post', 'slack_reply', 'sms_send', 'dispatch_book_confirm', 'dispatch_schedule_confirm', 'dispatch_crew_confirm', 'memory_add', 'memory_remove', 'person_settings_save', 'ops_task_save', 'ops_task_complete', 'ops_call_start', 'ops_conversation_mark'].includes(entry.name) || entry.chatOnly && (entry.name.startsWith('jose_desk_') || (entry.ownerOnly && entry.name.startsWith('donut_admin_'))), entry.name);
  }
});
