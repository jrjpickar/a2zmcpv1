import test from 'node:test';
import assert from 'node:assert/strict';
import mcp from '../netlify/functions/mcp.mjs';

const env = { MCP_KEY:'test-mcp-key-at-least-sixteen', DATA_MODE:'sample',
  ESTIMATING_URL:'https://desk.example', ESTIMATING_ACTION_KEY:'test-desk-key',
  ESTIMATING_DASHBOARD_USER_ID:'operator1', MCP_DESK_WRITE:'on' };
const item = { id:'co1', kind:'change_order', allowed:['save_proposal'],
  scopes:[{title:'Lobby',bullets:['Call 555-123-4567','sk-testabcdefghijklmnopqrstuv']}],
  exclusions:'Call 555-123-4567', request:{description:'Call 555-123-4567'} };
async function call(name, editable = true) {
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.actor,'operator1');
    if (name === 'jose_desk_edit_item') assert.equal(body.editor,true);
    return Response.json({job:{id:'co1',name:'Sample'},facts:[],item, ...(editable && {editable:true})});
  };
  const response = await mcp(new Request('https://ops.example/mcp', {method:'POST',
    headers:{Authorization:'Bearer '+env.MCP_KEY},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name,arguments:{jobId:'co1', ...(name === 'jose_desk_read' && {view:'item'})}}})}), {env,fetchImpl});
  return (await response.json()).result.structuredContent;
}
test('only the editor tool returns verified original contact text', async () => {
  const normal = await call('jose_desk_read');
  assert.equal(normal.item.scopes[0].bullets[0],'Call [phone]');
  const edit = await call('jose_desk_edit_item');
  assert.equal(edit.item.scopes[0].bullets[0],'Call 555-123-4567');
  assert.equal(edit.item.scopes[0].bullets[1],'[redacted]');
  assert.equal(edit.item.exclusions,'Call 555-123-4567');
  assert.equal(edit.item.request.description,'Call 555-123-4567');
  const old = await call('jose_desk_edit_item',false);
  assert.equal(old.verified,false);
  assert.equal(old.item,null);
});
