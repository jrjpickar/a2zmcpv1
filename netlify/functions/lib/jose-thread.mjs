// What one person and Jose said in jose_chat, so "what about last month?" makes sense and a chat can go on tomorrow or from another app.
// One private record per person (shared-memory.mjs names the person from the key, never from an argument). A shared key has none.
// Kept: the question and the answer, shortened. Never kept: email drafts, mailbox answers, or a turn that looks like it holds a secret.
// It is context for the model, not facts: the current report still wins. "Forget our chats" removes all of it.
import { createHash } from 'node:crypto';
import { update } from './jarvis-memory.mjs';
import { looksSecret } from './shared-memory.mjs';

export const THREAD_LIMITS = Object.freeze({ chats: 12, turns: 8, text: 600, days: 30 });
const PICK_UP_MS = 12 * 3600000; // a new chat that opens with "and what about ..." goes on with the last one, if that was recent
export const threadKey = personId => 'jose/chats/' + createHash('sha256').update('jose-chats:' + personId).digest('hex').slice(0, 40);
const empty = () => ({ chats: [] });
const clip = text => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, THREAD_LIMITS.text);
const live = (chats, now) => (Array.isArray(chats) ? chats : []).filter(chat => now - chat.at < THREAD_LIMITS.days * 86400000);

const FOLLOW = /^\s*(?:(?:ok(?:ay)?|so|hey|jose)[,\s]+)*(?:and\b|what about\b|how about\b|same (?:for|thing)\b|compared? (?:to|with)\b|why(?: is that| not)?\s*[?.!]*$|(?:tell me|say) more\b|go on\b|continue\b|break (?:it|that) down\b|explain (?:it|that)\b)/i;
const POINTS = /\b(?:that (?:job|bid|one|proposal|estimate)|this (?:job|bid|one|proposal|estimate)|the same (?:job|bid|one))\b/i;
// "It" alone counts only next to a word about a job: "when is it due", not "is it going to rain".
const IT = /\b(?:it|its|it's)\b/i, JOB_WORD = /\b(?:due|bid|stage|status|proposals?|estimates?|price[ds]?|cost|sent|scope|sheet|takeoff|won|lost|awarded|amount|total|worth|address|client|gc|change orders?)\b/i;
export const followsUp = text => FOLLOW.test(String(text));
export const pointsBack = text => { const t = String(text).replace(/[‘’]/g, "'"); return POINTS.test(t) || (IT.test(t) && JOB_WORD.test(t)); };
export const asksPast = text => /^\s*(?:(?:hey|hi|ok(?:ay)?|so|jose)[,\s]+)*(?:what (?:did|were|have) (?:we|i) (?:been )?(?:talk(?:ed|ing)?|discuss(?:ed|ing)?|ask(?:ed|ing)?(?: you)?|say(?:ing)?)\b(?: about)?(?: (?:last time|before|earlier|today|yesterday|this week|last week))?|where (?:did|were) we (?:leave|left) off|(?:show|list) (?:me )?(?:our|my) (?:last |recent |past )?chats)[\s?.!]*$/i.test(String(text));
export const asksClear = text => /^\s*(?:(?:hey|hi|ok(?:ay)?|jose|please)[,\s]+)*(?:forget|delete|clear|erase) (?:all )?(?:of )?(?:our|my) (?:past |old )?(?:chats?|conversations?|chat history)(?: (?:history|with you))?[\s.!]*$/i.test(String(text));

// { turns, preset, jobId } for this chat. Empty when there is nothing to go on.
export async function readThread(store, personId, conversationId, text, now = Date.now()) {
  const chats = live((await store.getWithMetadata(threadKey(personId), { type: 'json' }))?.data?.chats, now);
  const chat = chats.find(item => item.id === conversationId) || (followsUp(text) && chats[0] && now - chats[0].at < PICK_UP_MS ? chats[0] : null);
  return { turns: chat?.turns || [], preset: chat?.preset || null, jobId: chat?.jobId || null };
}
export const asHistory = turns => turns.flatMap(turn => [{ role: 'user', content: turn.q }, { role: 'assistant', content: turn.a }]);

export async function saveTurn(store, personId, conversationId, { question, answer, preset, jobId }, now = Date.now()) {
  if (looksSecret(question) || looksSecret(answer)) return false;
  await update(store, threadKey(personId), empty, data => {
    const chats = live(data.chats, now), chat = chats.find(item => item.id === conversationId) || { id: conversationId, turns: [] };
    chat.turns = [...chat.turns, { q: clip(question), a: clip(answer), at: now }].slice(-THREAD_LIMITS.turns);
    Object.assign(chat, { at: now }, { jobId: jobId || null }, preset && { preset }); // the job is the one this very turn was about, or none
    data.chats = [chat, ...chats.filter(item => item !== chat)].slice(0, THREAD_LIMITS.chats);
  });
  return true;
}

export async function clearThreads(store, personId) {
  await update(store, threadKey(personId), empty, data => { if (!data.chats.length) return false; data.chats = []; });
}

const dayOf = at => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' }).format(at);
export async function pastText(store, personId, now = Date.now()) {
  const turns = live((await store.getWithMetadata(threadKey(personId), { type: 'json' }))?.data?.chats, now).flatMap(chat => chat.turns).sort((a, b) => b.at - a.at).slice(0, 5);
  return turns.length ? 'You last asked me:\n' + turns.map(turn => '- ' + dayOf(turn.at) + ': ' + turn.q.slice(0, 160)).join('\n') + '\nAsk again and I will look up today\'s numbers.' : 'I have no saved chat with you yet.';
}
