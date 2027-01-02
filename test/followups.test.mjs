import test from 'node:test';
import assert from 'node:assert/strict';
import { staleBids, unscheduledWins } from '../netlify/functions/lib/metrics.mjs';

const today = '2026-11-30';
const won = (id, extra = {}) => ({ id, name: 'Job ' + id, pipelineId: 'demo', status: 'won', at: '2026-11-20', value: 100, ...extra });

test('unscheduled wins: matched by opportunity ID, with the reason', () => {
  const ghl = { pipelines: [{ id: 'demo', name: 'Demo' }, { id: 'co', name: 'Change Orders' }, { id: 'box', name: 'Containers' }],
    opportunities: [won('missing'), won('nodate'), won('nocrew'), won('ready'), won('worked'), won('booked'), won('closed'),
      won('change', { pipelineId: 'co' }), won('container', { pipelineId: 'box' }), won('old', { at: '2026-01-01' }), won('lost', { status: 'lost' })] };
  const dispatch = { jobDays: [{ jobId: 'worked' }], eodSheets: [], bookings: [{ opportunityId: 'booked' }],
    jobs: [{ jobId: 'nodate', crew: [{ name: 'A' }] }, { jobId: 'nocrew', reportDate: '2026-12-02', crew: [] },
      { jobId: 'ready', reportDate: '2026-12-02', crew: [{ name: 'A' }] }, { jobId: 'closed', active: false }] };
  const out = unscheduledWins(ghl, dispatch, today, { containerId: 'box' });
  assert.deepEqual(out.jobs.map(j => [j.id, j.reason]), [['missing', 'Not on Dispatch'], ['nocrew', 'No crew'], ['nodate', 'No date']]);
  assert.equal(out.count, 3);
});

test('a missing feed is null, never an empty list', () => {
  assert.equal(unscheduledWins({ opportunities: [] }, undefined, today), null);
  assert.equal(unscheduledWins(undefined, {}, today), null);
  assert.equal(staleBids(undefined, [], today), null);
});

test('stale bids: open Proposal Sent only, oldest first, names when GoHighLevel has them', () => {
  const row = (id, stageAt, extra = {}) => ({ id, pipelineId: 'main', stageId: 'sent', status: 'open', stageAt, ...extra });
  const estimating = { pipelines: [{ id: 'main', stages: [{ id: 'sent', name: 'Proposal Sent' }] }],
    opportunities: [row('new', '2026-11-28'), row('week', '2026-11-23'), row('old', '2026-10-01'), row('won', '2026-10-01', { status: 'won' }),
      row('other', '2026-10-01', { stageId: 'x' })] };
  const out = staleBids(estimating, [{ id: 'old', name: 'Tower gut', value: 5000 }], today);
  assert.deepEqual(out.jobs.map(j => [j.id, j.days, j.name, j.value]), [['old', 60, 'Tower gut', 5000], ['week', 7, null, null]]);
});
