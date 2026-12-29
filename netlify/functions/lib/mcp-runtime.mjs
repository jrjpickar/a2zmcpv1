// Bounded per-instance admission and tool telemetry. No request bodies, identities or credentials are logged.
const clients = new Map();
const stats = new Map();
let active = 0;
const limits = (env, key, fallback, max) => {
  const n = Number(env[key]);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
};

export function admit(client, env, now = Date.now()) {
  let state = clients.get(client);
  if (!state || now >= state.until) {
    if (!state && clients.size >= 1024) {
      for (const [key, entry] of clients) if (!entry.active && now >= entry.until) clients.delete(key);
      if (clients.size >= 1024) return null;
    }
    state = { count: 0, until: now + 60000, active: state?.active || 0 };
    clients.set(client, state);
  }
  if (state.count >= limits(env, 'MCP_RATE_PER_MINUTE', 120, 10000) ||
      state.active >= limits(env, 'MCP_CLIENT_CONCURRENCY', 4, 100) ||
      active >= limits(env, 'MCP_GLOBAL_CONCURRENCY', 24, 500)) return null;
  state.count++;
  state.active++;
  active++;
  return () => { clients.get(client).active--; active--; };
}

export function recordTool(name, outcome, duration, env) {
  const entry = stats.get(name) || { calls: 0, errors: 0, timeouts: 0, totalMs: 0, maxMs: 0, buckets: [0, 0, 0, 0, 0, 0, 0] };
  const boundaries = [10, 50, 100, 500, 1000, 5000];
  entry.calls++;
  if (outcome !== 'ok') entry.errors++;
  if (outcome === 'timeout') entry.timeouts++;
  entry.totalMs += duration;
  entry.maxMs = Math.max(entry.maxMs, duration);
  const index = boundaries.findIndex(bound => duration <= bound);
  entry.buckets[index < 0 ? boundaries.length : index]++;
  stats.set(name, entry);
  // The /mcp audit line already records each call with its duration. MCP_TOOL_LOGS=on adds this separate timing line.
  if (env.MCP_TOOL_LOGS === 'on') console.log(JSON.stringify({ event: 'mcp_tool', tool: name, outcome, durationMs: Math.round(duration) }));
}

export function mcpTelemetry() {
  return { active, tools: Object.fromEntries([...stats].map(([name, value]) => [name, { ...value,
    averageMs: Math.round(value.totalMs / value.calls), maxMs: Math.round(value.maxMs), bucketUpperBoundsMs: [10, 50, 100, 500, 1000, 5000, null] }])) };
}

export function executionDeadline(env, signal) {
  const timeout = AbortSignal.timeout(limits(env, 'MCP_TOOL_TIMEOUT_MS', 25000, 60000));
  return AbortSignal.any([timeout, signal]);
}

// Bound body reads before tool execution so a stalled upload cannot retain an admission slot.
export async function readBoundedMessage(request, env = {}) {
  const reader = request.body?.getReader();
  if (!reader) return JSON.parse('');
  const chunks = [];
  let size = 0;
  let timer;
  let abort;
  const interrupted = new Promise((_, reject) => {
    const stop = () => {
      reject(Object.assign(new Error('Request body timeout'), { status: 408 }));
      // Do not await cancellation. An underlying stream may never settle its cancel promise.
      void reader.cancel().catch(() => {});
    };
    abort = stop;
    timer = setTimeout(stop, limits(env, 'MCP_BODY_TIMEOUT_MS', 10000, 30000));
    if (request.signal.aborted) stop();
    else request.signal.addEventListener('abort', stop, { once: true });
  });
  try {
    const read = async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16000) {
          void reader.cancel().catch(() => {});
          throw Object.assign(new Error('Payload too large'), { status: 413 });
        }
        chunks.push(Buffer.from(value));
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    };
    return await Promise.race([read(), interrupted]);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

export async function waitForTool(work, signal) {
  if (signal.aborted) throw signal.reason;
  let cancel;
  const pending = new Promise((_, reject) => { cancel = () => reject(signal.reason); signal.addEventListener('abort', cancel, { once: true }); });
  try { return await Promise.race([work, pending]); }
  finally { signal.removeEventListener('abort', cancel); }
}

// Validate published input schemas. Core queries already enforce bounds and clamp requested limits.
export function validateArguments(schema, args, core = false) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new RangeError('Arguments must be an object.');
  for (const key of schema.required || []) if (!Object.hasOwn(args, key)) throw new RangeError(key + ' is required.');
  if (core) return;
  for (const [key, value] of Object.entries(args)) {
    const rule = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
    if (!rule) { if (schema.additionalProperties === false) throw new RangeError('Unknown argument: ' + key); continue; }
    if (rule.type === 'string' && typeof value !== 'string' || rule.type === 'integer' && !Number.isInteger(value) ||
        rule.type === 'boolean' && typeof value !== 'boolean') throw new RangeError(key + ' has an invalid type.');
    if (rule.enum && !rule.enum.includes(value)) throw new RangeError(key + ' must be one of ' + rule.enum.join(', ') + '.');
    if (typeof value === 'string' && (value.length > (rule.maxLength ?? 16000) || value.length < (rule.minLength ?? 0) ||
        rule.pattern && !new RegExp(rule.pattern).test(value))) throw new RangeError(key + ' has an invalid format or length.');
    if (typeof value === 'number' && (value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity))) throw new RangeError(key + ' is out of range.');
  }
}
