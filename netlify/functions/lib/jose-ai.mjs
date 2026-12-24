// "Have the AI write the bid." What the operator means, and how the answer is read back. Pure functions, no I/O.
// The bid itself is written by Gemini in the Desk (netlify/lib/ask-ai-bid.js there), from A2Z's training and pipeline.
import { usd } from './jose-bid.mjs';

export const AI_MS = 30 * 60000;
export const MAX_NOTES = 4000;
const AI = "(?:the\\s+|your\\s+)?(?:a\\.?i\\.?|gemini|auto[- ]?bid(?:der)?)(?:'s)?";
const POLITE = "(?:(?:hey|hi|ok(?:ay)?|yes|yeah|so|now|then|and|also|jose|please|just|can you|could you|go ahead and|actually|no)[,.!\\s]+)*";
const ai = new RegExp('\\b' + AI + '(?![\\w-])', 'i');
const notBid = /\b(?:change[- ]?orders?|c\.?o\.?\s*#?\d|e-?mails?|inbox|texts?|sms|slack|dispatch|report|dashboard)\b/i;
const asking = /\b(?:write|price|bid|estimate|quote|proposal|draft|do|handle|figure|run|build|make|work up|scope)\b/i;
const CHECK = new RegExp('^\\s*' + POLITE + '(?:(?:is|was|did|has)\\b[^.?!]*\\b(?:ready|done|finish(?:ed)?|back|come back)\\b|(?:any (?:news|word)|how(?:\'s| is))\\b|(?:check|read|show|give|tell|pull up)\\b[^.?!]*\\b(?:bid|it|back|ready|says?|said|have|has|got)\\b|what(?:\'s| is| did| does| do)\\b[^.?!]*\\b(?:bid|say|said|come up|got?|have|write|wrote|price)\\b|(?:ready|done)(?: yet)?\\s*[?.!]*$)', 'i');
const USE = new RegExp('^\\s*' + POLITE + "(?:let'?s\\s+)?(?:use|take|go with|save|keep)\\s+(?:it|that|this|(?:(?:the|that|this)\\s+)?(?:" + AI + '\\s+)?(?:bid|one|proposal))(?:\\s+(?:please|jose|bid))*[\\s.!]*$', 'i');
const REDO = new RegExp('^\\s*' + POLITE + '(?:redo|re-?write|try (?:it )?again|run (?:it )?again|ask (?:it )?again|start over|change|add|include|remove|take out|leave out|drop|make it|it\'?s|it is|there(?:\'s| is| are)|we(?:\'re| are| need)|tell (?:it|them|' + AI + ')|the crew|night|use)\\b', 'i');

// "Is the AI bid ready?" names the AI. Without it the words only count while an AI bid is open (isAiTalk).
export const isAiCheck = text => ai.test(text) && CHECK.test(text) && !notBid.test(text);
export const isAiAsk = text => ai.test(text) && asking.test(text) && !notBid.test(text) && !/^\s*(?:(?:hey|hi|ok(?:ay)?|jose)[,\s]+)*(?:how|why|when|who|where|which|what|does|did|is|are|was)\b/i.test(text);
// "How about now, is it ready?": short words that end in ready or done, wherever they start.
export const checksAi = text => CHECK.test(text) || (String(text).length < 60 && /\b(?:ready|done|finished)(?: yet| now)?[\s?.!]*$/i.test(text));
export const isAiUse = text => USE.test(text);
export const aiOpen = (state, now = Date.now()) => (state?.joseIntent === 'ai' && state.joseAi?.jobId && Number(state.joseAt) > now - AI_MS ? state.joseAi : null);
export function isAiTalk(text, state, now = Date.now()) {
  const open = aiOpen(state, now), t = String(text || '').trim();
  if (!open || !t || notBid.test(t)) return false;
  return open.needsNotes ? t.length > 7 && !/\?\s*$/.test(t) : checksAi(t) || USE.test(t) || REDO.test(t);
}

const tidy = text => String(text || '').replace(/\s+/g, ' ').replace(/^(?:[\s,.:;-]+|(?:for|on|at|to|with|and|please|it'?s|the job is)\b)+/i, '').replace(/[\s,:;-]+$/, '').trim().slice(0, MAX_NOTES);
// The job as told in the same breath: "have the AI write the bid for 9 Elm Ave: demo 2,400 SF of carpet" -> "demo 2,400 SF of carpet".
export function aiNotes(text, address = '') {
  const t = address ? String(text).replace(address, ' ') : String(text);
  const after = new RegExp('^[\\s\\S]*?\\b' + AI + '(?![\\w-])[^.:;]*?\\b(?:bid|proposal|quote|estimate|job|scope|price|it|this|that)\\b', 'i').exec(t);
  const rest = after ? tidy(t.slice(after[0].length)) : '';
  if (rest.split(' ').length >= 2) return rest;
  // The work came first: "price the carpet demo with the AI". Gemini reads past the request itself.
  const before = tidy(t.replace(new RegExp(POLITE + '(?:with|using|have|let|ask|get|tell)?\\s*' + AI + '(?![\\w-])', 'i'), ' '));
  return !rest && before.replace(/\b(?:write|do|make|draft|price|estimate|run|a|an|the|this|that|my|our|it|up|me|us|bid|proposal|quote|job|for|on|at|to|new|please|out|of|handle)\b/gi, ' ').trim().split(/\s+/).filter(Boolean).length >= 2 ? before : '';
}

// "Create a lead for 9 Elm Ave with Acme Corp and have the AI write the bid: demo carpet" -> the lead part and the bid part.
export function splitLead(text) {
  const m = new RegExp("[\\s,.;]*(?:\\b(?:and|then|also)\\b[\\s,]*)*(?:\\b(?:have|ask|let|get|tell|use)\\s+)?\\b" + AI + '(?![\\w-])', 'i').exec(text);
  return m && m.index > 0 && isAiAsk(text) ? { lead: text.slice(0, m.index), ai: text.slice(m.index) } : { lead: text, ai: isAiAsk(text) ? text : '' };
}

export function aiReadback(bid, { jobName = '', preview = null, voice = false } = {}) {
  const many = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  const head = 'The AI bid for ' + (jobName || 'this job') + ' is ' + usd(bid.bid) + '.';
  const scopes = voice
    ? ' ' + bid.scopes.map(s => s.title.toLowerCase() + ' at ' + s.price).join(', ') + '.'
    : '\n' + bid.scopes.map(s => s.title + ' ' + s.price + '\n' + s.lines.map(line => '- ' + line).join('\n')).join('\n') + '\n';
  const checks = [...(bid.warnings || [])], questions = bid.questions || [];
  const asks = !questions.length ? '' : voice ? ' It has ' + many(questions.length, 'question') + '. First: ' + questions[0] : 'Questions:\n' + questions.map(q => '- ' + q).join('\n') + '\n';
  const warns = !checks.length ? '' : voice ? ' Check this: ' + checks[0] : 'Check first:\n' + checks.map(w => '- ' + w).join('\n') + '\n';
  const effect = preview ? [preview.replaces ? 'It replaces the ' + many(preview.replaces, 'scope') + ' in the Desk now.' : '', preview.fillsCostSheet ? 'It also fills the cost sheet.' : ''].filter(Boolean).join(' ') : '';
  return head + scopes + asks + warns + (voice ? ' ' : '') + (effect ? effect + ' ' : '') + 'Say use it, or tell me what to change.';
}
