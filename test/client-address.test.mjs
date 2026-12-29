import assert from 'node:assert/strict';
import test from 'node:test';
import { clientAddress, normalizeAddress } from '../server/client-address.mjs';

test('normalizes socket addresses and rejects non-address values', () => {
  assert.equal(normalizeAddress('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeAddress('::ffff:7f00:1'), '127.0.0.1');
  assert.equal(normalizeAddress('2001:0DB8:0:0:0:0:0:1'), '2001:db8::1');
  for (const value of [undefined, '', 'localhost', '127.0.0.1:80', 'fe80::1%en0', '1.2.3.4, 5.6.7.8', ['1.2.3.4']]) {
    assert.equal(normalizeAddress(value), null);
  }
});

test('only an explicitly trusted immediate peer can supply the Cloudflare address', () => {
  const headers = { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.2' };
  assert.equal(clientAddress('127.0.0.1', headers, {}), '127.0.0.1');
  assert.equal(clientAddress('127.0.0.1', headers, { A2Z_TRUSTED_PROXY_IPS: '192.0.2.1' }), '127.0.0.1');
  const env = { A2Z_TRUSTED_PROXY_IPS: 'bad, ::ffff:127.0.0.1, 2001:db8::1' };
  assert.equal(clientAddress('127.0.0.1', headers, env), '203.0.113.9');
  assert.equal(clientAddress('2001:0db8::1', headers, env), '203.0.113.9');
  assert.equal(clientAddress('127.0.0.1', { 'cf-connecting-ip': 'invalid, 203.0.113.9' }, env), '127.0.0.1');
  assert.equal(clientAddress('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' }, env), '127.0.0.1');
  assert.equal(clientAddress(undefined, headers, env), 'unknown');
});
