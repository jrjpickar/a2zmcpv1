import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('the orange Call Jose button on phones has dark text that wins over the orange text rule', () => {
  const base = css.indexOf('.brief-bar #call-brain { font-weight');
  const phone = css.lastIndexOf('.brief-bar #call-brain {');
  assert.ok(base >= 0 && phone > base, 'the phone rule has the same strength and comes later');
  const rule = css.slice(phone, css.indexOf('}', phone));
  assert.match(rule, /background: var\(--accent\)/);
  assert.match(rule, /[^-]color: #1c1309/);
  // A weaker selector that paints the background is what hid the text.
  assert.doesNotMatch(css, /(?:^|[{}])\s*#call-brain \{[^}]*background/m);
});

test('the Call Jose button keeps its words beside the icon', () => {
  assert.match(html, /id="call-brain"><svg[^>]*aria-hidden="true">.*?<\/svg>Call Jose<\/button>/);
});
