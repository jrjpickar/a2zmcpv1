import assert from 'node:assert/strict';
import test from 'node:test';
import { deskRequest, projectIn } from '../netlify/functions/lib/jose-desk-read.mjs';

const state = { view: 'status', jobId: 'job1', offset: 0 };

test('a back-reference or bare descriptor keeps the job in focus', () => {
  for (const said of [
    'Can you look up the drafted proposal?',
    'I mean the drafted proposal for the TI that we just talked about.',
    'look up the latest proposal',
    'show me the draft proposal for that job we were just looking at',
  ]) {
    assert.equal(projectIn(said), '', said);
    const request = deskRequest(said, 'What is the status on the Pandora Evoke TI?', state);
    assert.equal(request?.jobId, 'job1', said);
    assert.equal(request?.query, undefined, said);
  }
});

test('a named job still searches by name', () => {
  assert.equal(projectIn('What is the status of Pandora Evoke TI'), 'Pandora Evoke TI');
  assert.equal(deskRequest('look up the proposal for Pandora Evoke TI', '', state)?.query, 'Pandora Evoke TI');
});
