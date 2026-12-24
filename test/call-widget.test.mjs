import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { boxSize, clampBox } from '../public/call-widget.mjs';
import { localNetworkAllowed } from '../public/call-page.mjs';
import { startLoader } from '../public/ghl-call-loader.mjs';

test('the call window always stays on the screen, on computers and phones', () => {
  for (const view of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 420 }]) {
    for (const small of [false, true]) {
      const size = boxSize(view, small);
      for (const [x, y] of [[-900, -900], [9000, 9000], [40, 40]]) {
        const at = clampBox({ x, y, ...size }, view);
        assert.ok(at.x >= 12 && at.y >= 12 && at.x + size.width <= view.width - 12 && at.y + size.height <= view.height - 12, JSON.stringify({ view, small, at, size }));
      }
    }
  }
});

test('a frame opens the Tailscale call only where the browser lets it', () => {
  const doc = (known, allowed) => ({ permissionsPolicy: { features: () => known, allowsFeature: name => allowed.includes(name) } });
  assert.equal(localNetworkAllowed(doc(['microphone', 'local-network-access'], ['microphone'])), false, 'HighLevel frame in Chrome');
  assert.equal(localNetworkAllowed(doc(['local-network-access'], ['local-network-access'])), true);
  assert.equal(localNetworkAllowed(doc(['local-network', 'local-network-access'], [])), false);
  assert.equal(localNetworkAllowed(doc(['microphone'], [])), true, 'a browser without the rule');
  assert.equal(localNetworkAllowed({}), true, 'Safari');
});

test('the HighLevel loader listens only to the A2Z frame and only on the top page', () => {
  assert.equal(startLoader({ top: {} }), null);
  const said = [], listeners = [];
  const frame = { contentWindow: { postMessage: (message, origin) => said.push([message, origin]) } };
  const win = { document: { querySelectorAll: () => [frame] }, localStorage: { getItem: () => null }, addEventListener: (type, fn) => listeners.push(fn) };
  win.top = win;
  assert.ok(startLoader(win));
  assert.equal(startLoader(win), null, 'loaded twice, runs once');
  const origin = new URL('../public/ghl-call-loader.mjs', import.meta.url).origin;
  const hear = event => listeners.forEach(fn => fn(event));
  hear({ origin: 'https://evil.example', source: frame.contentWindow, data: { type: 'a2z-call-hello' } });
  hear({ origin, source: {}, data: { type: 'a2z-call-hello' } });
  assert.equal(said.length, 0);
  hear({ origin, source: frame.contentWindow, data: { type: 'a2z-call-hello' } });
  assert.deepEqual(said, [[{ type: 'a2z-call-host', open: false }, origin]]);
});

test('Netlify may frame the private call page, the VM accepts it, and the loader can be read by HighLevel', async () => {
  const toml = await readFile(new URL('../netlify.toml', import.meta.url), 'utf8');
  assert.match(toml, /frame-src 'self' https:\/\/a2z-mcp\.tail24a93f\.ts\.net;/);
  for (const file of ['/ghl-call-loader.mjs', '/call-widget.mjs']) assert.ok(toml.includes('for = "' + file + '"\n[headers.values]\nAccess-Control-Allow-Origin = "*"'), file);
  const server = await readFile(new URL('../server/index.mjs', import.meta.url), 'utf8');
  assert.match(server, /frame-ancestors 'self' https:\/\/a2zmcpv1\.netlify\.app /);
});
