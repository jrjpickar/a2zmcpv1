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
      button.textContent = `${user.name} · ${user.active === false ? 'Inactive' : 'Active'} · ${user.slackUserId ? 'Slack linked' : 'No Slack'} · ${user.ghlUserId ? 'HighLevel linked' : 'No HighLevel'}`;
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
    form.elements.admin.checked = permissions[uid]?.admin ?? user.roles?.includes('admin') ?? false;
    form.elements.mailbox.checked = permissions[uid]?.mailbox ?? user.roles?.includes('mailbox') ?? false;
    form.elements.deskAdmin.checked = Boolean(user.deskAdmin);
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
    try { apply((await request()).users); if (selected && records[selected]) select(selected); status.textContent = ''; }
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
      const roles = (previous.roles || []).filter(role => !['admin', 'mailbox'].includes(role));
      for (const role of ['admin', 'mailbox']) if (form.elements[role].checked) roles.push(role);
      const user = { ...previous, name: form.elements.name.value.trim(), slackUserId: form.elements.slackUserId.value.trim() || null,
        ghlUserId: form.elements.ghlUserId.value.trim() || null, deskAdmin: form.elements.deskAdmin.checked, roles, accessManaged: true };
      apply(await request({ key: 'users', value: { ...records, [selected]: user }, expectedVersion: version }));
      select(selected); status.textContent = 'User saved.';
    });
  };
  toggle.onclick = () => void execute(async () => {
    const user = records[selected];
    const active = user.active === false;
    const updated = { ...user, active };
    apply(await request({ key: 'users', value: { ...records, [selected]: updated }, expectedVersion: version }));
    select(selected); status.textContent = active ? 'User reactivated.' : 'User offboarded. Sessions and person keys are revoked.';
  });
}
