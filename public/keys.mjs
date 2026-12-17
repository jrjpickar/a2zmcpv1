// Admin panel: make, list and revoke per-person MCP keys. The key is shown once, right after it is made.
export function mountKeys(root, headers) {
  const form = root.querySelector('form');
  const list = root.querySelector('ul');
  const status = root.querySelector('[role=status]');
  const secret = root.querySelector('output');
  let roles = [];
  async function request(body) {
    const response = await fetch('/api/keys', {
      headers: headers(body ? { 'Content-Type': 'application/json' } : {}),
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }
  async function users() {
    // The users list is the same one the Jarvis behavior panel edits.
    const response = await fetch('/api/behavior', { headers: headers() });
    const history = (await response.json()).users;
    const value = history?.versions?.[0]?.value || {};
    return (Array.isArray(value) ? value : Object.entries(value).map(([uid, user]) => ({ ...user, uid }))).filter(user => user.active !== false);
  }
  async function show() {
    const data = await request();
    roles = data.roles;
    const people = await users();
    const names = new Map(people.map(user => [user.uid, user.name]));
    form.elements.uid.replaceChildren(...people.map(user => new Option(user.name + ' (' + user.uid + ')', user.uid)));
    form.elements.roles.replaceChildren(...roles.map(role => {
      const label = document.createElement('label');
      const box = Object.assign(document.createElement('input'), { type: 'checkbox', name: 'role', value: role });
      label.append(box, ' ' + role + ' ');
      return label;
    }));
    list.replaceChildren(...data.keys.map(key => {
      const item = document.createElement('li');
      item.textContent = (names.get(key.uid) || key.uid) + ' · ' + key.roles.join(', ') + ' · ' + key.status + ' · expires ' + key.expires.slice(0, 10) + (key.label ? ' · ' + key.label : '') + ' ';
      if (key.status === 'active') {
        const revoke = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Revoke' });
        revoke.onclick = async () => {
          try { await request({ action: 'revoke', id: key.id }); status.textContent = 'Revoked.'; await show(); }
          catch (error) { status.textContent = error.message; }
        };
        item.append(revoke);
      }
      return item;
    }));
  }
  root.ontoggle = async () => {
    if (!root.open) return;
    try { await show(); status.textContent = ''; } catch (error) { status.textContent = error.message; }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    try {
      const picked = [...form.querySelectorAll('input[name=role]:checked')].map(box => box.value);
      const made = await request({ action: 'create', uid: form.elements.uid.value, roles: picked, label: form.elements.label.value || undefined, expires: form.elements.expires.value || undefined });
      secret.textContent = made.key;
      status.textContent = 'Copy this key now. It is not shown again. Give it to the person.';
      await show();
    } catch (error) { status.textContent = error.message; }
  };
}
