// Weekly review of Jose's calls: three numbers, the top misses, and masked examples. Text nodes only.
function node(tag, text = '', className = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  if (className) item.className = className;
  return item;
}

export function createReviewPanel(headers) {
  const panel = node('section', '', 'surface panel jose-review');
  panel.setAttribute('aria-labelledby', 'jose-review-title');
  const head = node('div', '', 'panel-head');
  const title = node('h2', 'Call review');
  title.id = 'jose-review-title';
  const refresh = node('button', 'Refresh');
  refresh.type = 'button';
  head.append(title, refresh);
  const intro = node('p', 'What went wrong on calls in the last 7 days. Names, addresses and messages are masked. Kept for 14 days.', 'muted');
  const status = node('p', '', 'muted');
  status.setAttribute('role', 'status');
  const stats = node('div', '', 'review-stats');
  const groups = node('div', '', 'review-groups');
  panel.append(head, intro, stats, groups, status);

  async function call(body) {
    const response = await fetch('/api/jose-review', body
      ? { method: 'POST', headers: headers({ 'content-type': 'application/json' }), body: JSON.stringify(body) } : { headers: headers() });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Call review is unavailable.');
    return data;
  }
  const stat = (label, value, before) => {
    const box = node('div', '', 'review-stat');
    box.append(node('span', label), node('strong', value), node('small', 'Week before: ' + before));
    return box;
  };
  function render({ thisWeek: now, lastWeek: was, groups: found }) {
    const done = week => (week.tasksStarted ? week.tasksFinished + ' of ' + week.tasksStarted : 'None');
    const perCall = week => (week.calls ? (week.repeatQuestions / week.calls).toFixed(1) : 'No calls');
    stats.replaceChildren(stat('Tasks finished', done(now), done(was)), stat('Repeated questions per call', perCall(now), perCall(was)),
      stat('Answers marked wrong', String(now.wrongAnswers), String(was.wrongAnswers)));
    groups.replaceChildren(...found.map(group => {
      const box = node('details', '', 'review-group');
      const summary = node('summary');
      summary.append(node('span', group.label), node('strong', String(group.count)));
      box.append(summary, ...group.examples.map(miss => {
        const item = node('article', '', 'review-miss');
        const top = node('div', '', 'review-miss-head');
        const remove = node('button', 'Mark handled');
        remove.type = 'button';
        remove.addEventListener('click', async () => {
          remove.disabled = true;
          try { await call({ action: 'dismiss', id: miss.id }); await load(); }
          catch (error) { status.textContent = error.message; remove.disabled = false; }
        });
        top.append(node('time', new Date(miss.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })), remove);
        item.append(top);
        for (const turn of miss.turns) {
          item.append(node('p', turn.you, 'you'));
          if (turn.jose) item.append(node('p', turn.jose, 'jose-said'));
        }
        if (miss.note) item.append(node('p', 'Note: ' + miss.note, 'muted'));
        return item;
      }));
      return box;
    }));
    status.textContent = found.length ? '' : now.calls ? 'No misses were caught this week.' : 'No calls recorded yet this week.';
  }
  async function load() {
    refresh.disabled = true;
    try { render(await call()); }
    catch (error) { status.textContent = error.message; }
    finally { refresh.disabled = false; }
  }
  refresh.addEventListener('click', load);
  panel.load = load;
  return panel;
}
