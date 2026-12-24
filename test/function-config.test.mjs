// Netlify reads each function's config from the source, without running it. A computed value passes every other test and then fails the deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { config } from '../netlify/functions/oauth.mjs';
import { RESOURCE_PATH } from '../netlify/functions/lib/oauth.mjs';

const folder = new URL('../netlify/functions/', import.meta.url);

test('every function config is plain values that Netlify can read', () => {
  let checked = 0;
  for (const name of readdirSync(folder).filter(file => file.endsWith('.mjs'))) {
    const source = readFileSync(new URL(name, folder), 'utf8');
    const start = source.search(/export const config\s*=/);
    if (start < 0) continue;
    const rest = source.slice(start).replace(/^export const config\s*=\s*/, '');
    const text = rest.slice(0, rest.indexOf('};') + 1);
    const bare = text.replace(/'[^'\n]*'|"[^"\n]*"/g, '0').replace(/\b\w+\s*:/g, '').replace(/\b(true|false|null)\b/g, '0');
    assert.match(bare, /^\{[\s\d,[\]{}]*\}$/, name + ': config must be literal');
    checked++;
  }
  assert.ok(checked > 10);
});

test('the sign-in paths match the address the sign-in is for', () => {
  assert.ok(config.path.includes('/.well-known/oauth-protected-resource' + RESOURCE_PATH));
});
