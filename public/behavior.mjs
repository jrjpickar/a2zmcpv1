import { askConfirm } from './dialogs.mjs';
export function mountBehavior(root, headers) {
  const form = root.querySelector('form');
  const status = root.querySelector('[role=status]');
  const { key, value, version } = form.elements;
  let history = {};
  const show = () => {
    const versions = history[key.value]?.versions || [];
    value.value = JSON.stringify(versions[0]?.value || {}, null, 2);
    version.replaceChildren(...versions.map(entry => new Option('Version ' + entry.version, entry.version)));
    form.elements.rollback.disabled = versions.length === 0;
    form.elements.newUser.hidden = key.value !== 'users';
    form.elements.importGhl.hidden = key.value !== 'users';
  };
  // Preview first (read only), then confirm. Apply adds only new people, with no role. A GHL error is shown, never treated as zero users.
  form.elements.importGhl.onclick = async () => {
    try {
      status.textContent = 'Reading HighLevel users...';
      const preview = await importRequest('preview');
      const { new: fresh, linked, deactivated } = preview.counts;
      if (!fresh) { status.textContent = 'Nothing to import. ' + linked + ' linked, ' + deactivated + ' deactivated in HighLevel.'; return; }
      const names = preview.users.filter(user => user.status === 'new').map(user => user.name || user.ghlUserId).join(', ');
      if (!await askConfirm('Add ' + fresh + ' new ' + (fresh === 1 ? 'person' : 'people') + ' from HighLevel with no role?\n' + names +
        '\n\n' + linked + ' already linked, ' + deactivated + ' deactivated in HighLevel (reported only). Existing people are not changed.')) { status.textContent = 'Import cancelled.'; return; }
      const done = await importRequest('apply');
      history = await request();
      show();
      status.textContent = 'Imported ' + done.added.length + '. Set roles by hand, then Save.';
    } catch (error) { status.textContent = 'Import failed: ' + error.message + ' The directory was not changed.'; }
  };
  async function importRequest(action) {
    const response = await fetch('/api/users/import', { method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ action }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }
  // Users are keyed by a universal user ID (u_ plus 10 base32 characters). It never changes once saved.
  form.elements.newUser.onclick = () => {
    try {
      const users = JSON.parse(value.value || '{}');
      const bytes = crypto.getRandomValues(new Uint8Array(10));
      const uid = 'u_' + [...bytes].map(byte => 'abcdefghijklmnopqrstuvwxyz234567'[byte & 31]).join('');
      users[uid] = { name: '', ghlUserId: null, slackUserId: null, deskAdmin: false, roles: [], active: true };
      value.value = JSON.stringify(users, null, 2);
      status.textContent = 'Added ' + uid + '. Fill in the name and IDs, then Save.';
    } catch { status.textContent = 'Fix the JSON first.'; }
  };
  async function request(body) {
    const response = await fetch('/api/behavior', {
      headers: headers(body ? { 'Content-Type': 'application/json' } : {}),
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }
  root.ontoggle = async () => {
    if (!root.open) return;
    try { history = await request(); show(); status.textContent = ''; }
    catch (error) { status.textContent = error.message; }
  };
  key.onchange = show;
  form.onsubmit = async event => {
    event.preventDefault();
    try {
      const name = key.value;
      const change = event.submitter === form.elements.rollback ? { rollback: Number(version.value) } : { value: JSON.parse(value.value) };
      // The users directory is saved against the version that was read, so a concurrent edit is refused instead of lost.
      history[name] = await request({ key: name, ...change, ...(name === 'users' && { expectedVersion: history.users?.version ?? 0 }) });
      show();
      status.textContent = 'Saved version ' + history[name].version;
    } catch (error) { status.textContent = error.message; }
  };
}

// Directory editor. The server validates IDs and uses the saved version to prevent lost updates.
export function mountUsers(root, headers) {
  const form = root.querySelector('form');
  const list = root.querySelector('[data-users]');
  const status = root.querySelector('[role=status]');
  const search = root.querySelector('[name=search]');
  const toggle = root.querySelector('[data-toggle-user]');
  const slackState = root.querySelector('[data-slack-state]'), slackOff = root.querySelector('[data-slack-off]');
  root.querySelector('[data-slack-page]').textContent = location.origin + '/connect-slack';
  let slack = null; // uid -> linked Slack ID. null means the list could not be read, which is not the same as "not connected".
  const slackText = (uid, user) => !user.slackUserId ? 'No Slack' : !slack ? 'Slack ID saved' : slack.get(uid) === user.slackUserId ? 'Slack connected' : 'Slack not connected yet';
  async function slackLinks(body) {
    const response = await fetch('/api/slack-link', { cache: 'no-store', headers: headers(body ? { 'Content-Type': 'application/json' } : {}),
      ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Slack links are unavailable.');
    return data;
  }
  const readSlack = async () => { try { slack = new Map((await slackLinks()).links.map(link => [link.uid, link.slackUserId])); } catch { slack = null; } };
  let records = {}, permissions = {}, version = 0, selected = null, busy = false;
  function render() {
    const query = search.value.trim().toLowerCase();
    const entries = Object.entries(records).filter(([uid, user]) =>
      [uid, user.name, user.slackUserId, user.ghlUserId].some(value => String(value || '').toLowerCase().includes(query)));
    list.replaceChildren(...entries.sort((a, b) => a[1].name.localeCompare(b[1].name)).map(([uid, user]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'user-admin-row';
      button.setAttribute('aria-pressed', String(uid === selected));
      button.textContent = `${user.name} · ${user.active === false ? 'Inactive' : 'Active'} · ${slackText(uid, user)} · ${user.ghlUserId ? 'HighLevel linked' : 'No HighLevel'}`;
      button.onclick = () => select(uid);
      return button;
    }));
    if (!entries.length) list.textContent = 'No users found.';
  }
  function select(uid, draft) {
    selected = uid;
    const user = records[uid] || draft;
    if (!user) { form.hidden = true; return; }
    form.hidden = false;
    root.querySelector('[data-user-title]').textContent = `${user.name || 'New user'} (${uid})`;
    for (const field of ['name', 'slackUserId', 'ghlUserId']) form.elements[field].value = user[field] || '';
    form.elements.dashboard.checked = permissions[uid]?.dashboard ?? (user.deskAdmin || user.roles?.some(role => ['dashboard', 'admin', 'mailbox'].includes(role))) ?? false;
    form.elements.admin.checked = permissions[uid]?.admin ?? user.roles?.includes('admin') ?? false;
    form.elements.mailbox.checked = permissions[uid]?.mailbox ?? user.roles?.includes('mailbox') ?? false;
    form.elements.deskAdmin.checked = Boolean(user.deskAdmin);
    slackState.textContent = slackText(uid, user) + (user.slackUserId && !slack ? '. Connection status is unavailable.' : '.');
    slackOff.hidden = !slack?.has(uid);
    toggle.hidden = !records[uid];
    toggle.textContent = user.active === false ? 'Reactivate user' : 'Offboard user';
    render();
  }
  async function request(body) {
    const response = await fetch('/api/behavior', { headers: headers(body ? { 'Content-Type': 'application/json' } : {}),
      ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'User management unavailable.');
    return data;
  }
  function apply(history) {
    version = history.version;
    root.querySelector('[data-directory-version]').textContent = version ? 'Version ' + version + ' · ' + new Date(history.versions[0].at).toLocaleString() : 'Directory has not been saved yet.';
    records = history.editorUsers || history.versions[0]?.value || history.initial || {};
    permissions = history.permissions || permissions;
    for (const [uid, user] of Object.entries(records)) if (user.accessManaged) delete permissions[uid];
    render();
  }
  async function execute(action) {
    if (busy) return;
    busy = true;
    status.textContent = 'Saving…';
    const controls = [...root.querySelectorAll('button,input:not([readonly])')].map(control => [control, control.disabled]);
    for (const [control] of controls) control.disabled = true;
    try { await action(); } catch (error) { status.textContent = error.message; }
    finally { for (const [control, disabled] of controls) control.disabled = disabled; busy = false; }
  }
  async function reload() {
    if (busy) return;
    try { const [data] = await Promise.all([request(), readSlack()]); apply(data.users); if (selected && records[selected]) select(selected); status.textContent = ''; }
    catch (error) { status.textContent = error.message; }
  }
  root.ontoggle = () => { if (root.open) void reload(); };
  root.querySelector('[data-refresh-users]').onclick = reload;
  search.oninput = render;
  root.querySelector('[data-add-user]').onclick = () => {
    const uid = 'u_' + [...crypto.getRandomValues(new Uint8Array(10))].map(byte => 'abcdefghijklmnopqrstuvwxyz234567'[byte & 31]).join('');
    select(uid, { name: '', active: true, roles: [] });
    form.elements.name.focus();
  };
  form.onsubmit = event => {
    event.preventDefault();
    void execute(async () => {
      const previous = records[selected] || { active: true, roles: [] };
      const roles = (previous.roles || []).filter(role => !['dashboard', 'admin', 'mailbox'].includes(role));
      if (!form.elements.dashboard.checked && ['admin', 'mailbox', 'deskAdmin'].some(name => form.elements[name].checked)) throw new Error('Administrator, mailbox and Desk write need "Can open this app". Turn it on, or turn those off.');
      for (const role of ['dashboard', 'admin', 'mailbox']) if (form.elements[role].checked) roles.push(role);
      const user = { ...previous, name: form.elements.name.value.trim(), slackUserId: form.elements.slackUserId.value.trim() || null,
        ghlUserId: form.elements.ghlUserId.value.trim() || null, deskAdmin: form.elements.deskAdmin.checked, roles, accessManaged: true };
      apply(await request({ key: 'users', value: { ...records, [selected]: user }, expectedVersion: version }));
      select(selected); status.textContent = 'User saved.';
    });
  };
  slackOff.onclick = async () => {
    const uid = selected;
    if (busy || !await askConfirm('Disconnect Slack for ' + (records[uid]?.name || uid) + '? Donut can no longer post as them until they connect again.')) return;
    void execute(async () => { await slackLinks({ action: 'unlink', uid }); await readSlack(); select(uid); status.textContent = 'Slack disconnected.'; });
  };
  toggle.onclick = () => void execute(async () => {
    const user = records[selected];
    const active = user.active === false;
    const updated = { ...user, active };
    apply(await request({ key: 'users', value: { ...records, [selected]: updated }, expectedVersion: version }));
    select(selected); status.textContent = active ? 'User reactivated.' : 'User offboarded. Sessions and person keys are revoked.';
  });
}

// Backup Groq keys. The key goes from the password box to the server and is cleared at once. It is never kept in the page or storage.
export function mountGroqKeys(root, headers) {
  const form = root.querySelector('form');
  const list = root.querySelector('[data-keys]');
  const status = root.querySelector('[role=status]');
  async function request(body) {
    const response = await fetch('/api/groq-keys', { cache: 'no-store', headers: headers(body ? { 'Content-Type': 'application/json' } : {}),
      ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Backup keys are unavailable.');
    return data;
  }
  function show(data) {
    list.replaceChildren(...data.keys.map(entry => {
      const row = document.createElement('li');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', 'Remove ' + entry.label);
      remove.onclick = async () => {
        if (!await askConfirm('Remove backup key "' + entry.label + '"?')) return;
        remove.disabled = true;
        try { show(await request({ action: 'remove', id: entry.id })); status.textContent = 'Removed. Also delete it at Groq if it is no longer needed.'; }
        catch (error) { remove.disabled = false; status.textContent = error.message; }
      };
      row.append(entry.label + ' · ' + (entry.usable ? 'ends in ' + entry.ending : 'cannot be read, remove it and add it again') + ' · added ' + new Date(entry.addedAt).toLocaleDateString() + ' ', remove);
      return row;
    }));
    if (!data.keys.length) list.textContent = 'No backup keys yet.';
    form.querySelector('button').disabled = data.keys.length >= data.max;
  }
  root.ontoggle = async () => {
    if (!root.open) { form.reset(); return; }
    try { show(await request()); status.textContent = ''; } catch (error) { list.textContent = ''; status.textContent = error.message; }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const body = { action: 'add', label: form.elements.label.value.trim(), key: form.elements.key.value.trim() };
    form.elements.key.value = '';
    const button = form.querySelector('button');
    button.disabled = true;
    status.textContent = 'Checking with Groq...';
    try { show(await request(body)); form.reset(); status.textContent = 'Saved.'; }
    catch (error) { button.disabled = false; status.textContent = error.message; }
  };
  return { clear() { form.reset(); list.replaceChildren(); status.textContent = ''; } };
}
