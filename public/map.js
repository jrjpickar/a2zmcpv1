export const stations = [
  { key: 'leads', x: -4.5, z: -3.6, color: '#7bad9a' },
  { key: 'proposals', x: -0.9, z: -4.7, color: '#9bb4c5' },
  { key: 'wins', x: 3.7, z: -4.1, color: '#cfad74' },
  { key: 'pipelines', x: 5.2, z: 0.9, color: '#c9a2d6' },
  { key: 'workforce', x: 2, z: 4.9, color: '#8da18a' },
  { key: 'runway', x: -3.8, z: 3.55, color: '#8bac98' },
  { key: 'system', x: -5.7, z: .1, color: '#b5ac94' },
  { key: 'mail', x: -6, z: 2.4, color: '#e8aa79' },
];

// The 2D map is the production fallback for browsers without WebGL. It keeps the 3D city's contract:
// metrics on every district, alerts, HQ, the Jose team (state, speech, flow), mail arrivals and selection.
const HQ = { key: 'hq' };
const hasValue = value => value != null && !['', '-', '—'].includes(String(value));

export function setupMap(canvas, labels, select, options = {}) {
  const context = canvas.getContext('2d');
  if (!context) return { update() {}, reset() {} };
  let angle = -.48;
  let tiles = [];
  let current = null;
  let drag;
  const buttons = new Map();
  for (const { key } of [...stations, HQ]) {
    const button = document.createElement('button');
    button.className = 'station';
    button.type = 'button';
    button.dataset.key = key;
    button.append(document.createElement('b'), document.createElement('span'));
    button.addEventListener('click', () => select(key));
    labels.append(button);
    buttons.set(key, button);
  }

  // Jose team dock: the 3D city's agent characters as buttons, with state, speech bubbles and hand-off pulses.
  const host = labels.parentElement;
  const dock = document.createElement('div');
  dock.className = 'map-dock';
  if (options.notice) {
    const note = document.createElement('p');
    note.className = 'map-note';
    note.setAttribute('role', 'status');
    note.append(options.notice + ' ');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Retry 3D';
    retry.addEventListener('click', () => location.reload());
    note.append(retry);
    dock.append(note);
  }
  const team = document.createElement('div');
  team.className = 'map-team';
  team.setAttribute('role', 'group');
  team.setAttribute('aria-label', 'Jose team');
  dock.append(team);
  host.append(dock);
  const chips = new Map();
  const timers = new Map();
  const later = (key, fn, ms) => { clearTimeout(timers.get(key)); timers.set(key, setTimeout(fn, ms)); };

  function setAgents(list) {
    const keep = new Set(list.map(agent => agent.id));
    for (const [id, chip] of chips) if (!keep.has(id)) { chip.remove(); chips.delete(id); }
    for (const agent of list) {
      let chip = chips.get(agent.id);
      if (!chip) {
        chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'agent-chip';
        chip.dataset.state = 'idle';
        const dot = document.createElement('i');
        if (agent.id === 'main') {
          dot.className = 'jose-avatar';
          dot.setAttribute('aria-hidden', 'true');
          dot.innerHTML = '<svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg"><circle cx="16" cy="16" r="15" fill="#242047"/><path d="M8 24q8 8 16 0v-4H8z" fill="#59d4cd"/><ellipse cx="16" cy="17" rx="8" ry="9" fill="#d99a69"/><path d="M4 13q12-5 24 0l-2 3H6z" fill="#e4bd69"/><path d="M9 12l3-7h8l3 7z" fill="#edcb78"/><path d="M12 21q4 3 8 0" fill="none" stroke="#58382e" stroke-width="2"/><circle cx="13" cy="17" r="1"/><circle cx="19" cy="17" r="1"/></svg>';
        }
        const name = document.createElement('span');
        const bubble = document.createElement('span');
        bubble.className = 'agent-bubble';
        bubble.hidden = true;
        chip.append(dot, name, bubble);
        chip.addEventListener('click', () => select('agent:' + agent.id));
        chips.set(agent.id, chip);
      }
      chip.classList.toggle('ghost', Boolean(agent.ghost));
      chip.style.setProperty('--c', agent.color || '#9aa6bd');
      chip.children[1].textContent = agent.name;
      team.append(chip);
    }
  }
  function mark(selected) {
    current = selected;
    for (const [key, button] of buttons) button.setAttribute('aria-pressed', String(key === selected));
    for (const [id, chip] of chips) chip.setAttribute('aria-pressed', String('agent:' + id === selected));
  }
  function flash(key, element, name, ms) {
    if (!element) return;
    element.classList.add(name);
    later(key + name, () => element.classList.remove(name), ms);
  }

  function render() {
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    context.scale(dpr, dpr);
    const scale = Math.min(width / 17, height / 10.5);
    const sin = Math.sin(angle), cos = Math.cos(angle);
    const depth = (x, z) => x * sin + z * cos;
    const project = (x, y, z) => [width / 2 + (x * cos - z * sin) * scale, height * .56 + (depth(x, z) * .44 - y) * scale];
    function polygon(points, color, edge) {
      context.beginPath();
      for (const [i, point] of points.entries()) {
        const [x, y] = project(...point);
        if (i) context.lineTo(x, y);
        else context.moveTo(x, y);
      }
      context.closePath();
      context.fillStyle = color;
      context.fill();
      if (edge) { context.strokeStyle = edge; context.stroke(); }
    }
    function block(x, z, radius, tall, color) {
      const base = [[x-radius, z-radius], [x+radius, z-radius], [x+radius, z+radius], [x-radius, z+radius]];
      const edges = base.map((a, i) => [a, base[(i+1) % 4]]).sort((a, b) =>
        depth(...a[0]) + depth(...a[1]) - depth(...b[0]) - depth(...b[1]));
      for (const [a, b] of edges) {
        polygon([[a[0],0,a[1]], [b[0],0,b[1]], [b[0],tall,b[1]], [a[0],tall,a[1]]], color + '86', '#181c17');
      }
      polygon(base.map(([bx, bz]) => [bx, tall, bz]), color, '#272e26');
    }
    polygon([[-7,0,-6.4], [7,0,-6.4], [7,0,6.4], [-7,0,6.4]], '#262e26', '#566153');
    for (let i = -6; i < 7; i++) {
      polygon([[i,0,-6], [i+.013,0,-6], [i+.013,0,6], [i,0,6]], '#515b4c');
      polygon([[-7,0,i], [7,0,i], [7,0,i+.013], [-7,0,i+.013]], '#515b4c');
    }
    for (const { x, z, color } of stations) {
      polygon([[0,0,0], [x,0,z], [x+.09,0,z+.1], [.09,0,.1]], color + 'b3');
    }
    const visibleStations = stations.filter(station => station.key !== 'mail' || tiles.some(tile => tile.key === 'mail'));
    const structures = [...visibleStations, { x: 0, z: 0, color: '#edb475', key: 'core' }]
      .sort((a, b) => depth(a.x, a.z) - depth(b.x, b.z));
    const labelPositions = [];
    for (const { key, x, z, color } of structures) {
      const core = key === 'core';
      const tile = tiles.find(item => item.key === key);
      const tall = core ? 2.35 : !tile || !hasValue(tile.value) && key !== 'mail' ? .35 : 1.5;
      block(x, z, core ? 1.28 : .85, .19, '#455246');
      if (key === 'mail') {
        for (let i = 0; i < 5; i++) {
          const y = .27 + i * .19;
          const offset = i % 2 ? .10 : -.10;
          polygon([[x-.68+offset,y,z-.43], [x+.68+offset,y,z-.43], [x+.68+offset,y,z+.43], [x-.68+offset,y,z+.43]], i % 2 ? '#efcfaa' : '#f9e8cf', '#a37756');
        }
        polygon([[x-.68-.10,1.03,z-.43], [x-.10,1.03,z+.16], [x+.68-.10,1.03,z-.43]], color, '#a37756');
      } else block(x, z, core ? .83 : .53, tall, color);
      if (core) {
        polygon([[-.83,tall,-.83], [.83,tall,-.83], [0,tall+1.05,0]], '#ffe2af');
        polygon([[.83,tall,.83], [-.83,tall,.83], [0,tall+1.05,0]], '#d99350');
        polygon([[-.83,tall,.83], [-.83,tall,-.83], [0,tall+1.05,0]], '#fbc88b');
        const top = project(0, tall + 1.05 + .45, 0);
        labelPositions.push({ key: 'hq', x: top[0], y: top[1] });
        continue;
      }
      const point = project(x, tall + .38, z);
      labelPositions.push({ key, x: point[0], y: point[1] });
    }
    // Give buttons room when two stations align during rotation.
    const placed = [];
    for (const point of labelPositions.sort((a, b) => a.y - b.y)) {
      const button = buttons.get(point.key);
      const half = button.offsetWidth / 2;
      const x = Math.min(width - half - 4, Math.max(half + 4, point.x));
      let y = point.y;
      const gap = (button.offsetHeight || 38) + 3;
      while (placed.some(p => Math.abs(p.x - x) < p.half + half + 4 && Math.abs(p.y - y) < gap)) y += gap + 1;
      button.style.left = x + 'px';
      button.style.top = y + 'px';
      placed.push({ x, y, half });
    }
  }

  canvas.addEventListener('pointerdown', event => {
    drag = { x: event.clientX, angle };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', event => {
    if (!drag) return;
    angle = drag.angle + (event.clientX - drag.x) / 160;
    render();
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(name, () => { drag = null; });
  new ResizeObserver(render).observe(canvas);
  return {
    update(next, selected, alerts = [], agents = [], urgent = 0) {
      tiles = next;
      buttons.get('mail').hidden = !tiles.some(tile => tile.key === 'mail');
      for (const [key, button] of buttons) {
        const tile = tiles.find(item => item.key === key);
        if (!tile) continue;
        button.children[0].textContent = tile.short || tile.title;
        const value = tile.value, figure = button.children[1];
        let badge = button.children[2];
        if (tile.badge) { if (!badge) button.append(badge = document.createElement('em')); badge.textContent = tile.badge; }
        else badge?.remove();
        figure.textContent = key === 'hq' ? (urgent ? urgent + ' signal' + (urgent === 1 ? '' : 's') + ' to watch' : 'Ask Groq') : hasValue(value) ? String(value) : '';
        figure.hidden = !figure.textContent;
        const alert = alerts.includes(key);
        button.classList.toggle('alert', alert);
        button.setAttribute('aria-label', [tile.title, figure.textContent, tile.badge, tile.sub, alert ? 'alert triggered' : ''].filter(Boolean).join(', '));
      }
      setAgents(agents);
      mark(selected);
      render();
    },
    select(selected) { mark(selected); },
    reset() { angle = -.48; render(); },
    deliverMail() { flash('mail', buttons.get('mail'), 'arrived', 3500); },
    agentState(id, state) {
      const chip = chips.get(id);
      if (!chip) return;
      chip.dataset.state = state;
      if (state === 'done') later(id + 'state', () => { chip.dataset.state = 'idle'; }, 6000);
      else clearTimeout(timers.get(id + 'state'));
    },
    agentSay(id, text, ms = 9000) {
      const chip = chips.get(id), bubble = chip?.children[2];
      if (!bubble) return;
      bubble.textContent = String(text || '').slice(0, 240);
      bubble.hidden = !bubble.textContent;
      later(id + 'say', () => { bubble.hidden = true; }, ms);
    },
    agentFlow(from, to, delay = 0) {
      setTimeout(() => { flash(from, chips.get(from), 'flow', 800); flash(to, chips.get(to), 'flow', 800); }, Math.max(0, delay) * 1000);
    },
  };
}
