// Privacy-conscious diagnostics for Jose calls. Counts and timings, not conversations.
//
// Collected: event kind, source system, failure reason, a latency bucket, a per-day hash of the user. Nothing else by default.
// Never collected: audio, transcripts, names, addresses, record IDs. Raw audio recording is not part of this module and is off.
// Masked copies of calls that went wrong are a separate store: see jose-learning.mjs.
// Retention: 14 days in memory per instance (a restart clears it). Delete: forgetUser() clears one person's events on request.
// Feedback: the caller can mark a turn "cut me off", "wrong name", "wrong job" or "other". Wording is only kept when the caller
// chooses to attach it, and only for that turn.
// Improvement loop: recurring kinds are listed by summary(). A person turns a recurring failure into a regression case and a reviewed
// change. Nothing here changes prompts, models, code or permissions, and nothing is written to personal memory.
import { createHash } from 'node:crypto';

export const RETENTION_MS = 14 * 86400000;
const MAX_EVENTS = 2000;
export const KINDS = ['held_sentence', 'forced_after_hold', 'barge_in', 'lookup_no_results', 'lookup_denied', 'lookup_unsupported', 'lookup_upstream', 'repeat_blocked',
  'task_switch', 'draft_saved', 'write_confirmed', 'stale_confirm_refused', 'late_turn_dropped', 'cache_hit', 'cache_stale', 'turn_latency'];
export const FEEDBACK = ['cut_me_off', 'wrong_name', 'wrong_job', 'wrong_system', 'too_slow', 'other'];
const bucket = ms => (ms < 500 ? '<500ms' : ms < 1000 ? '<1s' : ms < 2500 ? '<2.5s' : ms < 6000 ? '<6s' : '6s+');

export function createDiagnostics({ now = Date.now, salt = '' } = {}) {
  let events = [];
  const who = user => createHash('sha256').update(salt + new Date(now()).toISOString().slice(0, 10) + String(user || '')).digest('hex').slice(0, 12);
  const prune = () => { const cutoff = now() - RETENTION_MS; events = events.filter(e => e.at >= cutoff).slice(-MAX_EVENTS); };
  return {
    record(kind, { user, source = '', reason = '', ms } = {}) {
      if (!KINDS.includes(kind)) return false;
      events.push({ at: now(), kind, u: who(user), user: String(user || ''), source: String(source).slice(0, 20), reason: String(reason).slice(0, 30), ...(ms == null ? {} : { latency: bucket(ms) }) });
      prune();
      return true;
    },
    // note is stored only when the caller typed it for this feedback.
    feedback(user, turn, kind, note) {
      if (!FEEDBACK.includes(kind)) return false;
      events.push({ at: now(), kind: 'feedback:' + kind, u: who(user), user: String(user || ''), turn: String(turn || '').slice(0, 40), ...(typeof note === 'string' && note.trim() ? { note: note.trim().slice(0, 300) } : {}) });
      prune();
      return true;
    },
    forgetUser(user) { const before = events.length; events = events.filter(e => e.user !== String(user || '')); return before - events.length; },
    // What a reviewer sees: counts per kind and source, never the user key.
    summary() {
      prune();
      const out = {};
      for (const e of events) { const key = e.kind + (e.source ? ':' + e.source : '') + (e.reason ? ':' + e.reason : ''); out[key] = (out[key] || 0) + 1; }
      return { since: events[0]?.at ?? null, total: events.length, counts: out };
    },
    size: () => events.length,
  };
}
export const diagnostics = createDiagnostics({ salt: process.env.DASHBOARD_KEY || '' });
