import test from 'node:test';
import assert from 'node:assert/strict';
import { browserKind, chromeLink } from '../public/voice-browser.mjs';

test('Chrome and Edge are accepted; Safari, Firefox and iOS Safari are handed off', () => {
  const chrome = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
  assert.equal(browserKind(chrome), 'ok');
  assert.equal(browserKind('x', [{ brand: 'Microsoft Edge' }]), 'ok');
  assert.equal(browserKind(chrome + ' Edg/130.0'), 'ok');
  assert.equal(browserKind('Mozilla/5.0 (iPhone) AppleWebKit Version/17 Mobile Safari/604'), 'ios');
  assert.equal(browserKind('Mozilla/5.0 (iPhone) AppleWebKit CriOS/130 Mobile'), 'ok');
  assert.equal(browserKind('Mozilla/5.0 (Macintosh) Version/17 Safari/605'), 'other');
  assert.equal(browserKind('Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/130.0'), 'other');
  assert.equal(browserKind(chrome + ' OPR/110'), 'other');
});

test('iOS hand-off swaps the scheme and keeps the launch token', () => {
  assert.equal(chromeLink('https://a.example/voice.html#launch=abc.def'), 'googlechromes://a.example/voice.html#launch=abc.def');
});
