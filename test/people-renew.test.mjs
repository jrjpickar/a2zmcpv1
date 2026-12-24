import assert from 'node:assert/strict';
import test from 'node:test';
import { peopleCall } from '../public/people.mjs';

const reply = (status, data) => new Response(JSON.stringify(data), { status });

test('saving your own access signs in again and finishes the second save', async () => {
  let session = 'old', renewed = 0;
  const seen = [];
  const call = peopleCall(extra => ({ session, ...extra }), async () => { renewed++; session = 'new'; return true; }, async (path, options) => {
    seen.push([path, options.headers.session, options.body]);
    if (path === '/api/behavior') return reply(200, { ok: true });
    return options.headers.session === 'new' ? reply(200, { saved: true }) : reply(401, { error: 'Dashboard key required' });
  });
  await call('/api/behavior', { key: 'users' });
  assert.deepEqual(await call('/api/people', { uid: 'u_1' }), { saved: true });
  assert.equal(renewed, 1);
  assert.deepEqual(seen.slice(1), [['/api/people', 'old', '{"uid":"u_1"}'], ['/api/people', 'new', '{"uid":"u_1"}']]);
});

test('a request is repeated only once, only for 401, and only after a new sign-in', async () => {
  const count = async (status, renew) => {
    let sent = 0;
    await assert.rejects(peopleCall(() => ({}), renew, async () => { sent++; return reply(status, { error: 'no' }); })('/api/people', {}), /no/);
    return sent;
  };
  assert.equal(await count(401, async () => true), 2);
  assert.equal(await count(401, async () => false), 1);
  assert.equal(await count(401, async () => { throw new Error('HighLevel did not answer'); }), 1);
  assert.equal(await count(403, async () => true), 1);
  assert.equal(await count(409, async () => true), 1);
});

test('a save with no answer ends by itself and says what to do', async () => {
  const never = () => new Promise(() => {});
  const save = peopleCall(() => ({}), undefined, never, 30);
  await assert.rejects(save('/api/behavior', { key: 'users' }), /did not answer.*Press Refresh to see if it was saved/);
  await assert.rejects(save('/api/people'), /did not answer\. Try again/);
  const stuck = peopleCall(() => ({}), never, async () => Response.json({ error: 'Sign in again.' }, { status: 401 }), 30);
  await assert.rejects(stuck('/api/behavior', { key: 'users' }), /Sign in again/);
});
