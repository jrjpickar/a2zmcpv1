// Admin > People: link each person's Slack and HighLevel accounts by name, choose what they may do, and shape how Jose talks to them.
// The server checks every ID, saves the directory against the version that was read, and refuses anyone who may not open this.
import { askConfirm } from './dialogs.mjs';

const el = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children.flat().filter(Boolean)); return n; };
export const nameKey = name => String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim().split(/\s+/).join(' ');

// The one unlinked account with exactly this name, or null. Two people with the same name are never guessed.
export function suggestAccount(name, accounts, taken) {
  const key = nameKey(name);
  if (!key.includes(' ')) return null; // a first name alone is not enough to be sure
  const same = accounts.filter(account => nameKey(account.name) === key);
  return same.length === 1 && !taken.has(same[0].id) ? same[0] : null;
}
// People found in Slack or HighLevel who are not in the directory. The same full name in both becomes one row.
export function notAdded(records, slack, ghl) {
  const users = Object.values(records);
  const slackTaken = new Set(users.map(user => user.slackUserId)), ghlTaken = new Set(users.map(user => user.ghlUserId));
  // Someone already here who only misses this link belongs under "Needs a link". Listing them again would make a duplicate person.
  const waits = field => new Set(users.filter(user => !user[field]).map(user => nameKey(user.name)));
  const needSlack = waits('slackUserId'), needGhl = waits('ghlUserId');
  const freeSlack = slack.filter(person => !slackTaken.has(person.id) && !person.guest && !needSlack.has(nameKey(person.name))), freeGhl = ghl.filter(person => !ghlTaken.has(person.id) && !needGhl.has(nameKey(person.name)));
  const used = new Set();
  const rows = freeGhl.map(person => {
    const twin = freeGhl.filter(other => nameKey(other.name) === nameKey(person.name)).length === 1 ? suggestAccount(person.name, freeSlack, new Set()) : null;
    if (twin) used.add(twin.id);
    return { name: person.name, ghlUserId: person.id, slackUserId: twin?.id || null };
  });
  return [...rows, ...freeSlack.filter(person => !used.has(person.id)).map(person => ({ name: person.name, ghlUserId: null, slackUserId: person.id }))].sort((a, b) => a.name.localeCompare(b.name));
}

const ACCESS = [
  ['slack', 'Jose in Slack', 'Can DM or @mention Jose and use /call-a2z.'],
  ['dashboard', 'Company numbers', 'Opens this app and can ask Jose about revenue, bids and jobs.'],
  ['mailbox', 'Their mailbox', 'Jose and Donut can read their own email and save drafts. Works with the key they already have.'],
  ['brain', 'Brain snapshot', 'Donut can show them company numbers, open alerts and how Jose works. Read only. Jose memory stays with administrators.'],
  ['deskAdmin', 'Change Desk jobs', 'Can create leads, estimates and change orders, after a confirm.'],
  ['admin', 'Administrator', 'Diagnostics and the Jose workspace. This menu stays with the owner.'],
];
const PRESETS = [['Slack only', ['slack']], ['Office', ['slack', 'dashboard', 'mailbox']], ['Estimator', ['slack', 'dashboard', 'mailbox', 'deskAdmin']], ['Admin', ['slack', 'dashboard', 'mailbox', 'deskAdmin', 'admin']]];
const STYLES = ['Short answers', 'Answer in Spanish', 'Numbers first', 'Step by step'];
const MANAGED = ['dashboard', 'admin', 'mailbox', 'brain', 'slack-off'];
const BY_HAND = '__by_hand';
const newUid = () => 'u_' + [...crypto.getRandomValues(new Uint8Array(10))].map(byte => 'abcdefghijklmnopqrstuvwxyz234567'[byte & 31]).join('');
const initials = name => (name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0].toUpperCase()).join('') || '?';
const hue = uid => 'tone-' + [...uid].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 6;

// Changing your own access ends your session on purpose. renew() signs in again, and the refused request (401, so nothing ran) is sent once more.
// A request that gets no answer ends after waitMs, so the Save button always comes back.
export function peopleCall(headers, renew = async () => false, fetchImpl = (...args) => fetch(...args), waitMs = 25000) {
  const slow = body => new Error('The server did not answer. ' + (body ? 'Press Refresh to see if it was saved.' : 'Try again.'));
  const within = (work, body) => { let timer; return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(slow(body)), waitMs); })]).finally(() => clearTimeout(timer)); };
  return async (path, body) => {
    const send = () => within(ask(), body);
    const ask = () => fetchImpl(path, { cache: 'no-store', signal: AbortSignal.timeout(waitMs + 1000), headers: headers(body ? { 'Content-Type': 'application/json' } : {}), ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    let response = await send();
    if (response.status === 401 && await within(renew(), body).catch(() => false)) response = await send();
    const data = await within(response.json().catch(() => ({})), body);
    if (!response.ok) throw new Error(data.error || 'That did not work (HTTP ' + response.status + ').');
    return data;
  };
}

export function mountPeople(root, headers, { onCount = () => {}, renew } = {}) {
  let records = {}, permissions = {}, version = 0, slack = { people: [] }, ghl = { people: [] }, connected = null;
  let selected = null, draft = null, filter = 'all', dirty = false, busy = false, notes = [], removed = [], prefsReady = false, turn = 0;

  const call = peopleCall(headers, renew);

  // ---------- frame ----------
  const status = el('p', { className: 'people-status' });
  status.setAttribute('role', 'status');
  const stats = el('div', { className: 'people-stats' });
  const search = el('input', { type: 'search', placeholder: 'Search people' });
  search.setAttribute('aria-label', 'Search people');
  const filters = el('div', { className: 'people-filters' });
  const list = el('div', { className: 'people-list' });
  const editor = el('div', { className: 'people-editor' });
  const add = el('button', { type: 'button', className: 'primary' }, 'Add person');
  const refresh = el('button', { type: 'button' }, 'Refresh');
  root.replaceChildren(
    el('div', { className: 'pane-head' }, el('div', {}, el('h2', {}, 'People'), el('p', { className: 'muted' }, 'Who can use Jose, and how he works for each of them.')), el('div', { className: 'pane-actions' }, refresh, add)),
    stats, el('div', { className: 'people-grid' }, el('div', { className: 'people-side surface' }, search, filters, list), editor), status);

  const unmapped = user => user.active !== false && (!user.slackUserId || !user.ghlUserId);
  const inSlack = user => user.active !== false && user.slackUserId && !user.roles?.includes('slack-off');
  const accessOf = (uid, user) => ({ slack: !user.roles?.includes('slack-off'), deskAdmin: Boolean(user.deskAdmin),
    ...Object.fromEntries(['dashboard', 'mailbox', 'brain', 'admin'].map(role => [role, Boolean(permissions[uid]?.[role] ?? user.roles?.includes(role))])) });

  // ---------- list ----------
  function renderList() {
    const users = Object.entries(records), waiting = notAdded(records, slack.people, ghl.people);
    const counts = { all: users.filter(([, user]) => user.active !== false).length, map: users.filter(([, user]) => unmapped(user)).length,
      add: waiting.length, off: users.filter(([, user]) => user.active === false).length };
    onCount(counts.map);
    stats.replaceChildren(...[[counts.all, 'active'], [users.filter(([, user]) => inSlack(user)).length, 'use Jose in Slack'], [counts.map, 'missing an account link']]
      .map(([value, label]) => el('div', { className: 'surface people-stat' }, el('strong', {}, String(value)), el('span', {}, label))));
    filters.replaceChildren(...[['all', 'Active'], ['map', 'Needs a link'], ['add', 'Not added'], ['off', 'Off']].map(([id, label]) => {
      const chip = el('button', { type: 'button', className: 'people-filter' }, label + ' ' + counts[id]);
      chip.setAttribute('aria-pressed', String(filter === id));
      chip.onclick = () => { filter = id; renderList(); };
      return chip;
    }));
    const query = nameKey(search.value);
    const hit = (...values) => !query || values.some(value => nameKey(value).includes(query));
    if (filter === 'add') {
      const rows = waiting.filter(person => hit(person.name, person.slackUserId, person.ghlUserId)).map(person => {
        const button = el('button', { type: 'button', className: 'person-row' }, el('span', { className: 'avatar ' + hue(person.name) }, initials(person.name)),
          el('span', { className: 'person-text' }, el('strong', {}, person.name), el('small', {}, person.slackUserId && person.ghlUserId ? 'Found in Slack and HighLevel' : person.slackUserId ? 'Found in Slack' : 'Found in HighLevel')), el('span', { className: 'person-add' }, 'Add'));
        button.onclick = () => void start({ name: person.name, slackUserId: person.slackUserId, ghlUserId: person.ghlUserId });
        return button;
      });
      const problems = [slack.error, ghl.error].filter(Boolean).map(text => el('p', { className: 'people-note' }, text));
      list.replaceChildren(...problems, ...rows, ...(!rows.length && !problems.length ? [el('p', { className: 'muted' }, 'Everyone in Slack and HighLevel is already here.')] : []));
      return;
    }
    const shown = users.filter(([uid, user]) => (filter === 'off' ? user.active === false : filter === 'map' ? unmapped(user) : user.active !== false) && hit(user.name, uid, user.slackUserId, user.ghlUserId))
      .sort((a, b) => a[1].name.localeCompare(b[1].name));
    list.replaceChildren(...shown.map(([uid, user]) => {
      const access = accessOf(uid, user);
      const summary = user.active === false ? 'Access is off' : access.admin ? 'Administrator' : access.deskAdmin ? 'Can change Desk jobs' : access.dashboard ? 'Sees company numbers' : 'Basic access';
      const dot = (on, label) => { const mark = el('span', { className: 'link-dot' + (on ? ' on' : '') }, label); mark.title = label + (on ? ' linked' : ' not linked'); return mark; };
      const button = el('button', { type: 'button', className: 'person-row' }, el('span', { className: 'avatar ' + hue(uid) }, initials(user.name)),
        el('span', { className: 'person-text' }, el('strong', {}, user.name), el('small', {}, summary)), el('span', { className: 'link-dots' }, dot(user.slackUserId, 'Slack'), dot(user.ghlUserId, 'HighLevel')));
      button.setAttribute('aria-pressed', String(uid === selected));
      button.onclick = () => void select(uid);
      return button;
    }));
    if (!shown.length) list.append(el('p', { className: 'muted' }, users.length ? 'Nobody matches.' : 'Nobody is added yet. Add yourself first, as Admin.'));
  }

  // ---------- account picker ----------
  function picker({ label, field, source, user, others }) {
    const current = user[field] || '';
    const taken = new Map(Object.entries(others).filter(([, other]) => other[field]).map(([, other]) => [other[field], other.name]));
    const select = el('select', { name: field + 'Pick' });
    const byHand = el('input', { name: field, value: current, hidden: true, maxLength: 100, placeholder: field === 'slackUserId' ? 'Slack member ID, starts with U or W' : 'HighLevel user ID' });
    byHand.setAttribute('aria-label', label + ' ID');
    const hint = el('small', { className: 'muted' });
    const guess = suggestAccount(user.name, source.people, taken);
    const suggestion = el('button', { type: 'button', className: 'suggest', hidden: true });
    const group = (title, people, disabled) => people.length ? Object.assign(el('optgroup', { label: title }, people.map(person =>
      Object.assign(new Option(person.name + (person.title ? ', ' + person.title : person.handle && nameKey(person.handle) !== nameKey(person.name) ? ' (@' + person.handle + ')' : '') + (disabled ? ' (' + taken.get(person.id) + ')' : ''), person.id), { disabled })))) : null;
    select.append(...[new Option('Not linked', ''), current && !source.people.some(person => person.id === current) ? new Option('Linked: ' + current, current) : null,
      group('Available', source.people.filter(person => !taken.has(person.id)), false), group('Linked to someone else', source.people.filter(person => taken.has(person.id)), true), new Option('Enter an ID by hand…', BY_HAND)].filter(Boolean));
    const paint = () => {
      const typed = select.value === BY_HAND;
      byHand.hidden = !typed;
      if (!typed) byHand.value = select.value;
      suggestion.hidden = !guess || Boolean(byHand.value) || typed;
    };
    select.value = current;
    select.onchange = () => { paint(); if (select.value === BY_HAND) byHand.focus(); };
    if (guess) { suggestion.textContent = 'Link ' + guess.name; suggestion.onclick = () => { select.value = guess.id; paint(); touch(); }; }
    if (source.error) hint.textContent = source.error;
    paint();
    return el('div', { className: 'account' }, el('label', { className: 'field' }, el('span', {}, label), select), byHand, suggestion, hint.textContent ? hint : null);
  }

  // ---------- editor ----------
  let form = null;
  const touch = () => { dirty = true; const save = form?.querySelector('[data-save]'); if (save) { save.disabled = false; if (!draft) save.textContent = 'Save changes'; } };
  const leave = async () => !dirty || await askConfirm('Leave without saving the changes to ' + (form?.elements.name.value || 'this person') + '?');
  async function select(uid) {
    if (busy || (uid === selected && !draft) || !await leave()) return;
    selected = uid; draft = null; status.textContent = '';
    renderList(); renderEditor();
  }
  async function start(user = {}) {
    if (busy || !await leave()) return;
    selected = newUid();
    const first = !Object.keys(records).length;
    draft = { name: '', slackUserId: null, ghlUserId: null, active: true, deskAdmin: first, roles: first ? ['dashboard', 'admin', 'mailbox'] : [], ...user };
    status.textContent = '';
    renderList(); renderEditor(); touch();
    if (!draft.name) form.elements.name.focus();
  }

  function renderEditor(saved = false) {
    dirty = false; notes = []; removed = []; prefsReady = false;
    const user = draft || records[selected];
    if (!user) { form = null; editor.replaceChildren(el('div', { className: 'surface people-empty' }, el('h3', {}, 'Pick a person'), el('p', { className: 'muted' }, 'Or open "Not added" to bring in someone from Slack or HighLevel.'))); return; }
    const uid = selected, off = user.active === false, access = accessOf(uid, user);
    const others = Object.fromEntries(Object.entries(records).filter(([id]) => id !== uid));
    const card = (title, hint, ...children) => el('section', { className: 'surface person-card' }, el('h3', {}, title), hint ? el('p', { className: 'muted' }, hint) : null, ...children);

    const boxes = {};
    const toggles = ACCESS.map(([id, title, hint]) => {
      boxes[id] = el('input', { type: 'checkbox', name: id, checked: access[id] });
      return el('label', { className: 'access-row' }, boxes[id], el('span', {}, el('strong', {}, title), el('small', {}, hint)));
    });
    const presets = PRESETS.map(([label, on]) => {
      const button = el('button', { type: 'button', className: 'preset' }, label);
      button.onclick = () => { for (const [id] of ACCESS) boxes[id].checked = on.includes(id); touch(); paintPresets(); };
      return [button, on];
    });
    const paintPresets = () => { for (const [button, on] of presets) button.setAttribute('aria-pressed', String(ACCESS.every(([id]) => boxes[id].checked === on.includes(id)))); };
    // Mailbox, Desk changes and Administrator all need the app itself, so the switches keep each other consistent.
    boxes.dashboard.addEventListener('change', () => { if (!boxes.dashboard.checked) for (const id of ['mailbox', 'deskAdmin', 'admin']) boxes[id].checked = false; });
    for (const id of ['mailbox', 'deskAdmin', 'admin']) boxes[id].addEventListener('change', () => { if (boxes[id].checked) boxes.dashboard.checked = true; });

    const about = el('textarea', { name: 'about', rows: 3, maxLength: 1000, placeholder: 'e.g. Runs the demo crews in Orange County. Cares about schedules and dump runs.' });
    const style = el('textarea', { name: 'style', rows: 2, maxLength: 500, placeholder: 'e.g. Short answers, in Spanish.' });
    const enabled = el('input', { type: 'checkbox', name: 'enabled', checked: true });
    const chips = STYLES.map(text => { const chip = el('button', { type: 'button', className: 'people-filter' }, '+ ' + text); chip.onclick = () => { if (style.disabled || style.value.includes(text)) return; style.value = (style.value.trim() ? style.value.trim().replace(/[.]?$/, '. ') : '') + text + '.'; touch(); }; return chip; });
    const noteList = el('ul', { className: 'person-notes' });
    const prefsState = el('p', { className: 'muted' });
    const drawNotes = () => noteList.replaceChildren(...notes.map(note => {
      const drop = el('button', { type: 'button' }, 'Remove');
      drop.setAttribute('aria-label', 'Remove note: ' + note.text);
      drop.onclick = () => { removed.push(note.id); notes = notes.filter(item => item !== note); drawNotes(); touch(); };
      return el('li', {}, el('span', {}, note.text), drop);
    }));
    const prefsFields = [about, style, enabled];
    async function loadPrefs() {
      if (draft) { prefsReady = true; return; }
      for (const field of prefsFields) field.disabled = true;
      prefsState.textContent = 'Loading…';
      const mine = ++turn;
      try {
        const { prefs } = await call('/api/people?uid=' + encodeURIComponent(uid));
        if (mine !== turn) return;
        about.value = prefs.about; style.value = prefs.style; enabled.checked = prefs.enabled !== false; notes = prefs.notes;
        prefsState.textContent = notes.length ? 'Notes they saved with "remember:"' : 'No saved notes. They can DM Jose "remember: ..." or "my settings".';
        drawNotes();
        for (const field of prefsFields) field.disabled = false;
        prefsReady = true;
      } catch (error) { if (mine === turn) prefsState.textContent = error.message; }
    }

    const slackLine = !user.slackUserId ? null : !connected ? 'Posting as themselves: status unavailable.' : connected.get(uid) === user.slackUserId ? 'Connected to post in Slack as themselves.' : 'To let them post as themselves, send them ' + location.origin + '/connect-slack';
    const disconnect = connected?.has(uid) ? el('button', { type: 'button' }, 'Disconnect Slack posting') : null;
    if (disconnect) disconnect.onclick = async () => {
      if (busy || !await askConfirm('Stop posting in Slack as ' + user.name + '? They can connect again later.')) return;
      void run(async () => { await call('/api/slack-link', { action: 'unlink', uid }); await readConnected(); renderEditor(); return 'Slack posting disconnected.'; });
    };
    const save = el('button', { type: 'submit', className: 'primary', disabled: !draft, title: draft ? '' : 'Nothing to save. Change something first.' }, draft ? 'Add person' : saved ? 'Saved ✓' : 'Save changes');
    save.dataset.save = '';
    const power = draft ? el('button', { type: 'button' }, 'Cancel') : el('button', { type: 'button', className: off ? '' : 'danger' }, off ? 'Turn access back on' : 'Turn off all access');
    power.onclick = async () => {
      if (busy) return;
      if (draft) { draft = selected = null; dirty = false; renderList(); renderEditor(); return; }
      if (!off && !await askConfirm('Turn off all access for ' + user.name + '? Their sessions and person keys stop working now. Their history is kept.')) return;
      void run(async () => { await saveUser(uid, { ...records[uid], active: off }); renderList(); renderEditor(); return off ? 'Access is on again. They need to sign in fresh.' : 'Access is off.'; });
    };

    form = el('form', { className: 'person-form' },
      el('div', { className: 'surface person-top' }, el('span', { className: 'avatar big ' + hue(uid) }, initials(user.name)),
        el('label', { className: 'field' }, el('span', {}, 'Name'), el('input', { name: 'name', value: user.name || '', required: true, maxLength: 80, autocomplete: 'off' })),
        el('span', { className: 'badge ' + (off ? 'bad' : draft ? 'warn' : 'ok') }, off ? 'Off' : draft ? 'New' : 'Active')),
      card('Accounts', 'Pick their name. No IDs to copy.', el('div', { className: 'accounts' },
        picker({ label: 'Slack', field: 'slackUserId', source: slack, user, others }), picker({ label: 'HighLevel', field: 'ghlUserId', source: ghl, user, others })),
      slackLine ? el('p', { className: 'muted' }, slackLine) : null, disconnect),
      card('Access', null, el('div', { className: 'presets' }, presets.map(([button]) => button)), el('div', { className: 'access-list' }, toggles)),
      card('How Jose works for them', 'Only their answers use this. It changes wording, never access.',
        el('label', { className: 'field' }, el('span', {}, 'About them'), about), el('label', { className: 'field' }, el('span', {}, 'How they like answers'), style), el('div', { className: 'people-filters' }, chips),
        el('label', { className: 'access-row' }, enabled, el('span', {}, el('strong', {}, 'Use these settings'), el('small', {}, 'Off keeps them saved but unused.'))), prefsState, noteList),
      el('div', { className: 'person-bar' }, save, power));
    form.addEventListener('input', touch);
    form.addEventListener('change', () => { touch(); paintPresets(); });
    form.onsubmit = event => {
      event.preventDefault();
      const adding = Boolean(draft);
      void run(async () => {
        const f = form.elements, base = draft || records[uid];
        const roles = (base.roles || []).filter(role => !MANAGED.includes(role));
        for (const role of ['dashboard', 'admin', 'mailbox', 'brain']) if (boxes[role].checked) roles.push(role);
        if (!boxes.slack.checked) roles.push('slack-off');
        const prefs = prefsReady ? { uid, about: about.value, style: style.value, enabled: enabled.checked, removeNotes: removed } : null;
        await saveUser(uid, { ...base, name: f.name.value.trim(), slackUserId: f.slackUserId.value.trim() || null, ghlUserId: f.ghlUserId.value.trim() || null, deskAdmin: boxes.deskAdmin.checked, roles, accessManaged: true });
        draft = null;
        if (filter === 'add') filter = 'all';
        renderList();
        let problem = '';
        if (prefs) try { await call('/api/people', prefs); } catch (error) { problem = error.message; }
        // Keep what was typed on screen when only the second save failed, so nothing has to be written again.
        if (problem) { throw new Error('Accounts and access are saved. The Jose settings are not: ' + problem); }
        renderEditor(true);
        return adding ? 'Added.' : 'Saved.';
      });
    };
    paintPresets();
    editor.replaceChildren(form);
    void loadPrefs();
  }

  // ---------- data ----------
  async function run(action) {
    if (busy) return;
    busy = true;
    status.textContent = 'Saving…';
    status.classList.remove('bad');
    const controls = [...root.querySelectorAll('button,input,select,textarea')].filter(control => !control.disabled);
    for (const control of controls) control.disabled = true;
    root.setAttribute('aria-busy', 'true');
    const button = form?.querySelector('[data-save]'), label = button?.textContent;
    if (button) button.textContent = 'Saving…';
    try {
      const done = status.textContent = await action();
      setTimeout(() => { if (status.textContent === done) status.textContent = ''; }, 5000);
    }
    catch (error) { status.textContent = error.message; status.classList.add('bad'); }
    finally { for (const control of controls) control.disabled = false; if (button) button.textContent = label; root.removeAttribute('aria-busy'); busy = false; }
  }
  function applyUsers(history) {
    version = history.version;
    records = history.editorUsers || history.versions[0]?.value || {};
    permissions = history.permissions || permissions;
    for (const [uid, user] of Object.entries(records)) if (user.accessManaged) delete permissions[uid];
  }
  const saveUser = async (uid, user) => applyUsers(await call('/api/behavior', { key: 'users', value: { ...records, [uid]: user }, expectedVersion: version }));
  const readConnected = async () => { try { connected = new Map((await call('/api/slack-link')).links.map(link => [link.uid, link.slackUserId])); } catch { connected = null; } };
  async function readAccounts() {
    const [slackList, ghlList] = await Promise.allSettled([call('/api/people'), call('/api/users/import', { action: 'preview' }), readConnected()]);
    const failed = result => ({ people: [], error: result.reason.message });
    slack = slackList.status === 'rejected' ? failed(slackList) : { people: slackList.value.slack.people || [], error: slackList.value.slack.error };
    ghl = ghlList.status === 'rejected' ? failed(ghlList) : { people: ghlList.value.users.filter(user => user.status !== 'deactivated').map(user => ({ id: user.ghlUserId, name: user.name || user.ghlUserId })) };
  }
  async function load() {
    if (busy || !await leave()) return;
    status.classList.remove('bad');
    status.textContent = 'Loading…';
    try {
      applyUsers((await call('/api/behavior')).users);
      draft = null;
      if (!records[selected]) selected = null;
      renderList(); renderEditor();
      // The directory shows at once. Slack and HighLevel names follow, and do not redraw a form that is being edited.
      await readAccounts();
      renderList();
      if (!dirty) renderEditor();
      status.textContent = dirty ? 'Slack and HighLevel names are ready. Save, then pick again to use them.' : '';
    } catch (error) { status.textContent = error.message; status.classList.add('bad'); }
  }
  search.oninput = renderList;
  add.onclick = () => void start();
  refresh.onclick = () => void load();
  let loaded = false;
  return { open() { if (!loaded) { loaded = true; void load(); } }, reload: load };
}
