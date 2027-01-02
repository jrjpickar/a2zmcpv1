import test from 'node:test';
import assert from 'node:assert/strict';
import { declutter } from '../src/declutter.mjs';

const box = (x, y) => ({ x, y, w: 100, h: 20 });
const overlap = (a, b) => Math.abs(a.x - b.x) < 100 && Math.abs(a.y - b.y) < 20;

test('labels that overlap are stacked, others stay put', () => {
  const out = declutter([box(200, 200), box(210, 205), box(220, 195), box(600, 200)]);
  for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) assert.ok(!overlap(out[i], out[j]), i + ' and ' + j);
  assert.deepEqual(out[0], { x: 200, y: 200 });
  assert.deepEqual(out[3], { x: 600, y: 200 });
});

test('a label under a button or the top edge moves down', () => {
  const button = { left: 0, right: 200, top: 10, bottom: 50 };
  assert.equal(declutter([box(100, 40)], [button])[0].y, 74);
  const [first, second] = declutter([box(400, 22), box(400, 22)]);
  assert.ok(second.y > first.y);
});
