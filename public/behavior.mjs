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
  };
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
      history[name] = await request({ key: name, ...change });
      show();
      status.textContent = 'Saved version ' + history[name].version;
    } catch (error) { status.textContent = error.message; }
  };
}
