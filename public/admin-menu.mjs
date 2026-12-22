// The admin menu: one list of sections on the left, one section open at a time. It moves the existing panels, so their IDs and code stay as they are.
// The server decides who may open it (access.menu) and refuses everyone else. Hiding the tab is only the visible half.
const NS = 'http://www.w3.org/2000/svg';
const icons = {
  people: ['M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M2 21a7 7 0 0 1 14 0', 'M16 3.5a4 4 0 0 1 0 7', 'M18.5 14.5A7 7 0 0 1 22 21'],
  alerts: ['M6 9a6 6 0 1 1 12 0c0 6 2.5 7 2.5 7h-17S6 15 6 9', 'M10 20a2.2 2.2 0 0 0 4 0'],
  keys: ['M8 20a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z', 'M11.5 11.5 20 3', 'm16 7 3 3'],
  jose: ['M4 5h16v11H9l-5 4Z', 'M8 9h8', 'M8 12h5'],
  research: ['M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13Z', 'm15.5 15.5 5 5'],
};
function icon(name) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of icons[name] || []) { const path = document.createElementNS(NS, 'path'); path.setAttribute('d', d); svg.append(path); }
  return svg;
}
const el = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children.filter(Boolean)); return n; };

// sections: [{ id, title, hint, nodes: [element], onOpen? }]
export function mountAdminMenu(root, sections) {
  const warning = el('p', { className: 'admin-warning', hidden: true }, 'Every administrator can open this menu. To make it yours only, set A2Z_OWNER_GHL_USER_ID to your HighLevel user ID on the server.');
  const nav = el('div', { className: 'admin-nav' });
  nav.setAttribute('role', 'tablist');
  nav.setAttribute('aria-label', 'Admin sections');
  nav.setAttribute('aria-orientation', 'vertical');
  const body = el('div', { className: 'admin-body' });
  const items = new Map();
  let current = null;
  for (const section of sections) {
    const count = el('span', { className: 'admin-count', hidden: true });
    const tab = el('button', { type: 'button', id: 'admin-tab-' + section.id, className: 'admin-tab' }, icon(section.id),
      el('span', { className: 'admin-tab-text' }, el('strong', {}, section.title), el('small', {}, section.hint)), count);
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', 'admin-' + section.id);
    const pane = el('div', { id: 'admin-' + section.id, className: 'admin-pane', hidden: true }, ...section.nodes);
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-labelledby', tab.id);
    tab.onclick = () => open(section.id);
    nav.append(tab);
    body.append(pane);
    items.set(section.id, { section, tab, pane, count });
  }
  nav.addEventListener('keydown', event => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const ids = [...items.keys()];
    open(ids[(ids.indexOf(current) + step + ids.length) % ids.length]);
    items.get(current).tab.focus();
  });
  // Each panel loads its data when its <details> opens, and forgets typed keys when it closes.
  const toggle = (pane, on) => { for (const details of pane.querySelectorAll(':scope > details')) details.open = on && !details.hidden; };
  function open(id) {
    if (!items.has(id)) id = [...items.keys()][0];
    const changed = id !== current;
    current = id;
    for (const [key, { tab, pane }] of items) {
      const on = key === id;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
      pane.hidden = !on;
      if (changed || !on) toggle(pane, on);
    }
    items.get(id).section.onOpen?.();
  }
  root.replaceChildren(el('header', { className: 'admin-head' }, el('div', {}, el('h1', { id: 'settings-title' }, 'Admin'), el('p', { className: 'muted' }, 'People, alerts, keys and how Jose behaves.'))),
    warning, el('div', { className: 'admin-shell' }, nav, body));
  return {
    show: () => open(current),
    close: () => { for (const { pane } of items.values()) toggle(pane, false); current = null; },
    setCount(id, value) { const { count } = items.get(id); count.hidden = !value; count.textContent = value || ''; },
    setPrivate: value => { warning.hidden = value; },
  };
}
