import assert from 'node:assert/strict';
import test from 'node:test';

// Minimal DOM: enough for setupMap to build its buttons, dock and agent chips.
class El {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.style = { setProperty() {} }; this.attrs = {}; this.handlers = {}; this.hidden = false; this.textContent = ''; this.offsetWidth = 60; this.offsetHeight = 36; this.parentElement = null;
    const set = new Set(); this.classList = { add: c => set.add(c), remove: c => set.delete(c), toggle: (c, on) => (on ? set.add(c) : set.delete(c)), contains: c => set.has(c) }; }
  append(...items) { for (const item of items) { if (typeof item === 'string') { this.textContent += item; continue; } item.remove(); item.parentElement = this; this.children.push(item); } }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); }
  addEventListener(name, fn) { this.handlers[name] = fn; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  click() { this.handlers.click?.(); }
  getContext() { return new Proxy({}, { get: () => () => {}, set: () => true }); }
  getBoundingClientRect() { return { width: 800, height: 500 }; }
  setPointerCapture() {}
}
globalThis.document = { createElement: tag => new El(tag) };
globalThis.window = { devicePixelRatio: 1 };
globalThis.ResizeObserver = class { observe() {} };
globalThis.location = { reload() {} };

const { setupMap, stations } = await import('../public/map.js');
const tiles = [
  { key: 'leads', title: 'New leads', short: 'Leads', value: '14', sub: 'Primary pipeline' },
  { key: 'runway', title: 'Financial runway', short: 'Runway', value: '-', sub: 'Cash feed needed' },
  { key: 'hq', title: 'A2Z HQ', short: 'HQ', value: '', sub: '' },
];
const agents = [{ id: 'main', name: 'Jose', color: '#ffb547' }, { id: 'systems', name: 'Systems', color: '#7fb2ff' }];

function mount(notice) {
  const host = new El('div'), canvas = new El('canvas'), labels = new El('div'), picked = [];
  host.append(canvas, labels);
  const view = setupMap(canvas, labels, id => picked.push(id), notice ? { notice } : {});
  return { view, labels, host, picked };
}
const button = (labels, key) => labels.children.find(b => b.dataset.key === key);

test('fallback exposes the same API the 3D city gives the page', () => {
  const { view } = mount();
  for (const name of ['update', 'select', 'reset', 'deliverMail', 'agentState', 'agentSay', 'agentFlow']) assert.equal(typeof view[name], 'function', name);
});

test('every district and HQ is a button that shows its metric and selects on click', () => {
  const { view, labels, picked } = mount();
  assert.equal(labels.children.length, stations.length + 1);
  view.update(tiles, 'leads', ['leads'], agents, 1);
  const leads = button(labels, 'leads');
  assert.equal(leads.children[0].textContent, 'Leads');
  assert.equal(leads.children[1].textContent, '14');
  assert.equal(leads.attrs['aria-pressed'], 'true');
  assert.ok(leads.classList.contains('alert'));
  assert.match(leads.attrs['aria-label'], /New leads, 14, Primary pipeline, alert triggered/);
  assert.equal(button(labels, 'runway').children[1].hidden, true, 'a missing value is hidden, not shown as zero');
  assert.equal(button(labels, 'hq').children[1].textContent, '1 signal to watch');
  button(labels, 'hq').click();
  button(labels, 'leads').click();
  assert.deepEqual(picked, ['hq', 'leads']);
});

test('the Jose team is selectable, shows state and speech, and follows the agent list', () => {
  const { view, host, picked } = mount();
  view.update(tiles, null, [], agents);
  const team = host.children.at(-1).children.at(-1);
  assert.equal(team.children.length, 2);
  const [jose, systems] = team.children;
  jose.click();
  assert.deepEqual(picked, ['agent:main']);
  view.agentState('systems', 'busy');
  assert.equal(systems.dataset.state, 'busy');
  view.agentSay('systems', 'Pulling numbers', 10);
  assert.equal(systems.children[2].textContent, 'Pulling numbers');
  assert.equal(systems.children[2].hidden, false);
  view.select('agent:systems');
  assert.equal(systems.attrs['aria-pressed'], 'true');
  assert.equal(jose.attrs['aria-pressed'], 'false');
  view.update(tiles, null, [], [agents[0]]);
  assert.equal(team.children.length, 1, 'a removed agent leaves the dock');
  view.agentSay('gone', 'no chip', 10);
});

test('mail arrival pulses the mail district, and the notice offers a 3D retry', () => {
  const { view, labels, host } = mount('3D view unavailable.');
  view.update([...tiles, { key: 'mail', title: 'Mail', short: 'Mail', value: '3 unread messages', sub: 'Inbox' }], null, [], []);
  view.deliverMail([{}]);
  assert.ok(button(labels, 'mail').classList.contains('arrived'));
  const note = host.children.at(-1).children[0];
  assert.match(note.textContent, /3D view unavailable/);
  assert.equal(note.children[0].textContent, 'Retry 3D');
});
