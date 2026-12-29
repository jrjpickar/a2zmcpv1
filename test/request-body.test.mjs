import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readBoundedBody } from '../server/request-body.mjs';

test('VM body reader accepts bounded bodies', async () => {
  const stream = new PassThrough();
  const result = readBoundedBody(stream, 4, 1000);
  stream.end('1234');
  assert.equal((await result).toString(), '1234');
});

test('VM body reader rejects oversized and stalled uploads', async () => {
  const large = new PassThrough();
  const result = readBoundedBody(large, 3, 1000);
  large.write('1234');
  await assert.rejects(result, { status: 413 });
  large.destroy();
  const stalled = new PassThrough();
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(readBoundedBody(stalled, 10, 20), { status: 408 }); }
  finally { clearTimeout(keepAlive); stalled.destroy(); }
});
