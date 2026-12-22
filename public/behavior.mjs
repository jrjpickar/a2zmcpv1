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
