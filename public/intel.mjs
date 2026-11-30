export function mountIntel(root, headers) {
  const form = root.querySelector('form');
  const output = root.querySelector('pre');
  const status = root.querySelector('[role=status]');
  const tools = root.querySelector('[data-intel-tools]');
  const approve = root.querySelector('[data-intel-approve]');
  let approval = null;
  async function request(path, body) {
    const response = await fetch('/api/intel' + path, {
      headers: headers(body ? { 'Content-Type': 'application/json' } : {}),
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'Intel is unavailable.');
    return value;
  }
  root.querySelector('[data-intel-refresh]').onclick = async () => {
    try {
      const value = await request('?view=status');
      status.textContent = value.tools.available + ' tools available';
      output.textContent = JSON.stringify(value.knowledgeSources, null, 2);
    } catch (error) { status.textContent = error.message; }
  };
  const resetApproval = () => { approval = null; approve.disabled = true; };
  root.querySelector('[data-intel-discover]').onclick = async () => {
    resetApproval();
    try {
      const { tools: discovered } = await request('?view=tools&fresh=1');
      tools.elements.tool.replaceChildren(...discovered.filter(tool => tool.available).map(tool =>
        new Option(tool.title || tool.name, tool.name)));
      status.textContent = 'Tools loaded.';
    } catch (error) { status.textContent = error.message; }
  };
  tools.onsubmit = async event => {
    event.preventDefault();
    resetApproval();
    try {
      const result = await request('', { op: 'tool.run', tool: tools.elements.tool.value,
        args: JSON.parse(tools.elements.arguments.value) });
      approval = result.approval || null;
      approve.disabled = !approval;
      status.textContent = approval ? 'Review the tool and arguments before approving.' : 'Tool completed.';
      output.textContent = JSON.stringify(result, null, 2);
    } catch (error) { status.textContent = error.message; }
  };
  approve.onclick = async () => {
    const id = approval?.id;
    if (!id) return;
    resetApproval();
    try {
      const result = await request('', { op: 'tool.approve', id });
      output.textContent = JSON.stringify(result, null, 2);
      status.textContent = 'Approval processed.';
    } catch (error) { status.textContent = error.message; }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    status.textContent = 'Researching…';
    try {
      const result = await request('', { op: 'research', objective: form.elements.objective.value, web: true });
      output.textContent = [result.answer || result.error || 'No answer returned.',
        ...(result.sources || []).filter(source => result.answer?.includes('[' + source.id + ']'))
          .map(source => '[' + source.id + '] ' + (source.title || source.path || source.url || source.type))
      ].join('\n');
      status.textContent = '';
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  };
}
