// Turn endpointing: when has the caller finished speaking?
//
// Silence alone cannot tell "finished" from "thinking". "Hey Jose, I need you to draft..." then a breath is not a turn.
// So the wait after the last words depends on what was said:
//   complete  a finished thought, answer now (no added wait)
//   soft      a finished thought that usually has a recipient or detail still to come ("draft an email"), short extra wait
//   hard      a sentence that stops mid-way ("I need you to draft", "to", "and"), longer extra wait
// The wait is capped so a caller who really did stop is never kept waiting long. Pure functions, shared by the page and the server.

export const HOLD_MS = Object.freeze({ complete: 0, soft: 700, hard: 1800, max: 4000 });

// Words that cannot end a sentence. A transcript that stops on one is unfinished.
const DANGLING = new Set(('a an the to for of and or but with about on at in from by into onto over under as than which who whom whose if so because ' +
  'then when while my our your his their its some any um uh er hmm need needs want wants would could should can will ' +
  'i we he she they is are was were am does ' +
  'draft write send create make call tell ask check find pull show get give put set open start jose').split(/\s+/));
// Finished, but a caller who says only this usually has a name, an address or a message still to give.
const NEEDS_OBJECT_END = /\b(?:e-?mail|message|text|note|reply|change orders?|proposal|estimate|lead|draft)\s*$/i;
// Whole questions that end on a dangling word. Speech to text often leaves the question mark off.
const WHOLE_QUESTION = /^(?:(?:hey|hi|ok(?:ay)?|so|and|please|jose|um+|uh+)[,\s]+)*(?:(?:can you tell me|tell me|do you know)\s+)?(?:who (?:am i|i am)|who am i signed in as|who are you talking to|what do i have access to)[.\s]*$/i;
const GREETING_ONLY = /^\s*(?:(?:hey|hi|hello|yo|ok(?:ay)?|good (?:morning|afternoon|evening))[,\s]*)*(?:jose)?[,.!\s]*$/i;
const words = text => String(text || '').toLowerCase().replace(/[^a-z0-9'\s-]/g, ' ').split(/\s+/).filter(Boolean);

export function completeness(text) {
  const raw = String(text || '').trim();
  if (!raw) return 'complete';
  if (/(?:\.\.\.|…|[,;:-])\s*$/.test(raw)) return 'hard';
  if (GREETING_ONLY.test(raw)) return 'hard';
  if (/[?!]\s*$/.test(raw)) return 'complete';
  if (WHOLE_QUESTION.test(raw)) return 'soft';
  const list = words(raw);
  const last = list.at(-1);
  if (!last) return 'complete';
  if (list.length === 1 && DANGLING.has(last)) return 'hard';
  if (DANGLING.has(last) && !/^(?:email|e-mail|text|message)$/.test(last)) return 'hard';
  if (/\.\s*$/.test(raw)) return NEEDS_OBJECT_END.test(raw.replace(/[.!\s]+$/, '')) ? 'soft' : 'complete';
  return NEEDS_OBJECT_END.test(raw) ? 'soft' : 'complete';
}

export const holdFor = (text, holds = HOLD_MS) => holds[completeness(text)] ?? 0;

// Later words continue earlier ones. A repeated opening ("draft an email. Draft an email to Art") is not doubled.
export function joinFragments(prefix, next) {
  const a = String(prefix || '').trim().replace(/[,\s]+$/, '').replace(/(?:\.\.\.|…)$/, '');
  const b = String(next || '').trim();
  if (!a) return b;
  if (!b) return a;
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (lb.startsWith(la)) return b;
  return a + ' ' + b;
}

// Collects transcript pieces, waits the hold for what was said so far, then flushes the joined text once.
// A new piece restarts the wait. The total wait from the first piece never passes holds.max.
export function createTurnJoiner({ flush, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, holds = HOLD_MS } = {}) {
  let text = '';
  let first = 0;
  let timer = null;
  const done = () => {
    clearTimer(timer);
    timer = null;
    const out = text;
    text = '';
    first = 0;
    if (out) flush(out);
  };
  return {
    add(piece) {
      const next = joinFragments(text, piece);
      if (!next) return;
      if (!text) first = now();
      text = next;
      clearTimer(timer);
      const wait = Math.min(holdFor(text, holds), Math.max(0, first + holds.max - now()));
      if (wait <= 0) return done();
      timer = setTimer(done, wait);
    },
    // The caller started talking over Jose, left, or typed: nothing held should fire later.
    cancel() { clearTimer(timer); timer = null; text = ''; first = 0; },
    held: () => text,
  };
}
