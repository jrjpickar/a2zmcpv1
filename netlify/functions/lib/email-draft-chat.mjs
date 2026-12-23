// Drafting an email in a chat with Jose: ask, see the draft, change it in plain words, then "save it". Used by jose_chat (Donut, Claude,
// ChatGPT), the dashboard chat and Slack. The words come from composeEmail. Nothing is ever sent.
//
// The open draft is held for 30 minutes, per person and per chat, so the next message can change it. It is deleted once saved or dropped.
// save is given where the chat may write a draft (dashboard, Slack). jose_chat is read only, so there "save it" returns the draft with
// ready: true and the client saves it with the draft tool.
import { createHash, randomUUID } from 'node:crypto';
import { ExposedError } from './http.mjs';
import { composeEmail } from './email-compose.mjs';
import { inboxPage } from './mail-feed.mjs';
import { emailFields, isEmailDraftStart, matchContacts } from './jose-task.mjs';

export const HOLD_MS = 30 * 60000;
export const draftKey = (...parts) => 'mail/draft-chat/' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40);

const ID = /(?:^|\s)([A-Za-z][\w./ -]{0,80}?:\d{1,20}:\d{1,10})(?=$|[\s.,!?])/;
const REPLY = /\b(?:draft|write|compose|prepare|start)\b[^.?!]{0,30}?\b(?:reply|response|answer)\b(?=\s+(?:to|for|back)\b|[\s.]*$)|^\s*(?:(?:please|can you|jose)[,\s]+)*reply to\b/i;
export const startsDraft = text => isEmailDraftStart(text) || (REPLY.test(text) && !/\b(?:change[- ]?orders?|proposal|text message|sms)\b/i.test(text));
const EASY = "(?:(?:ok(?:ay)?|yes|yeah|yep|sure|please|great|perfect|good|that'?s good|looks good)[,.!\\s]+)*";
const SAVE = new RegExp('^\\s*' + EASY + "(?:save(?: it| that| this| the draft)?(?: (?:to|in)(?: my)? drafts?)?|looks good|sounds good|perfect|approved?)(?:[,\\s]+(?:please|thanks?(?: you)?))*[.!\\s]*$", 'i');
const YES = /^\s*(?:ok(?:ay)?[,\s]+)?(?:confirm(?:ed)?|yes|yep|yeah|do it|go ahead)[.!\s]*$/i;
const DROP = /^\s*(?:ok(?:ay)?[,\s]+)?(?:cancel|never ?mind|forget (?:it|the (?:draft|email))|drop it|discard(?: it| the draft)?|delete (?:it|the draft)|no thanks?)[.!\s]*$/i;
const SEND = /^\s*(?:(?:ok(?:ay)?|yes|please|now|go ahead and|can you)[,\s]+)*send (?:it|that|this|the (?:draft|email))\b/i;
const QUESTION = /^\s*(?:what|who|whose|which|when|where|why|how|is|are|was|were|do|does|did|has|have|list|show|find|search|check|look|pull|open|status)\b/i;
const CHANGE = /\b(?:it|its|shorter|longer|short|brief|formal|casual|friendl\w*|polite\w*|firm\w*|tone|subject|body|cc|copy|draft|e-?mail|wording|word|sentence|paragraph|line|sign|greeting|add|remove|delete|take out|change|replace|mention|include|say|says|tell|ask|instead|also|thank|apologi[sz]e|spanish|english|translate|address(?:ed)? to)\b/i;

const show = draft => ['To: ' + (draft.to || '(not set, tell me the address)'), ...(draft.cc ? ['Cc: ' + draft.cc] : []), 'Subject: ' + (draft.subject || '(none)'), '', draft.body].join('\n');
const HOWTO = 'Tell me what to change, or say "save it" to put it in your Drafts. I never send email.';

// "Reply to Sam's email about the permit" names no ID. Look for it in the latest mail, and say so when it is not clear which one is meant.
async function findOriginal(text, { env, fetchImpl, mailbox }) {
  const id = ID.exec(text)?.[1]?.trim();
  if (id) return { id };
  const words = (text.toLowerCase().match(/[\p{L}\d]{3,}/gu) || []).filter(word => !/^(?:the|and|for|from|with|that|this|his|her|their|our|you|please|jose|draft|write|compose|prepare|start|reply|response|answer|e?mails?|message|last|latest|recent|about|regarding|saying|say|says|tell|telling|him|them|she|they|can|will|would|back|to)$/.test(word));
  const about = words.slice(0, 12), seen = [];
  let cursor = null;
  for (let page = 0; page < 2; page++) {
    const { messages, nextCursor } = await inboxPage({ token: env.MCP_MAIL_TOKEN.trim(), fetchImpl, mailbox, cursor });
    seen.push(...messages);
    if (!(cursor = nextCursor)) break;
  }
  const scored = seen.map(message => { const hay = (message.from + ' ' + message.subject).toLowerCase(); return { message, score: about.filter(word => hay.includes(word)).length }; }).sort((a, b) => b.score - a.score);
  if (scored[0]?.score && scored[0].score > (scored[1]?.score || 0)) return { id: scored[0].message.id };
  const tied = scored.filter(item => item.score && item.score === scored[0].score);
  // Several from the same thread or sender: the newest is the one to answer.
  if (tied.length && new Set(tied.map(item => item.message.from)).size === 1) return { id: tied[0].message.id };
  if (!tied.length && seen.length && /\b(?:last|latest|newest|most recent)\b/i.test(text)) return { id: seen[0].id };
  return { ask: tied.length ? 'Which email do you mean? ' + tied.slice(0, 3).map(item => '"' + item.message.subject.slice(0, 80) + '" from ' + String(item.message.from || 'unknown').slice(0, 60)).join(', or ') + '.'
    : 'I did not find that email in your latest mail. Tell me who it is from and the subject, or give me its ID.' };
}

// People the caller named. Only a clear single match is used; two people called Art are never guessed between.
function namedPeople(text, contacts) {
  const usable = contacts.filter(contact => contact?.name && contact.email);
  const name = emailFields(text).name;
  const exact = name ? matchContacts(name, usable).exact : [];
  const lower = ' ' + text.toLowerCase().replace(/[^\p{L}\d]+/gu, ' ') + ' ';
  const full = usable.filter(contact => contact.name.trim().includes(' ') && lower.includes(' ' + contact.name.toLowerCase().replace(/[^\p{L}\d]+/gu, ' ').trim() + ' '));
  const people = [...(exact.length === 1 ? exact : []), ...full];
  return { people: [...new Map(people.map(({ name: who, email }) => [email, { name: who, email }])).values()].slice(0, 5), unclear: exact.length > 1 ? exact.slice(0, 3).map(contact => contact.name) : null };
}

// null = this message is not about a draft. Otherwise { reply, draft?, replyToId?, ready?, saved? }.
// options: { env, fetchImpl, openStore, key, mailbox(), contacts(), senderName, save(draft, id)?, plainYes } plainYes=false: a bare "yes" is for someone else.
export async function draftTurn(text, { env, fetchImpl, openStore, key, mailbox, contacts = async () => [], senderName, save = null, plainYes = true, now = Date.now }) {
  const starting = startsDraft(text);
  let store = null, held = null;
  try {
    store = await openStore();
    held = (await store.getWithMetadata(key, { type: 'json' }))?.data || null;
  } catch { store = null; }
  const drop = async () => { try { await store?.delete(key); } catch { /* it expires by itself */ } };
  if (held && !(held.at > now() - HOLD_MS)) { held = null; await drop(); }
  if (!starting && !held) return null;

  // The mailbox is checked again on every turn, so a draft is only ever shown to and saved for the mailbox it was written in.
  if (!starting) {
    const saving = SAVE.test(text) || (plainYes && YES.test(text));
    const dropping = DROP.test(text), sending = SEND.test(text);
    if (!saving && !dropping && !sending && (QUESTION.test(text) || !CHANGE.test(text) || text.length > 2000)) return null;
    if (dropping) { await drop(); return { reply: 'Okay, I dropped the draft. Nothing was saved.' }; }
    if ((await mailbox()) !== held.mailbox) { await drop(); return { reply: 'That draft was for another mailbox, so I dropped it. Tell me what to write.' }; }
    if (sending) return { reply: 'I never send email. Say "save it" and I will put it in your Drafts, then you send it from the Inbox.', draft: held.draft };
    if (saving) {
      if (!save) return { reply: 'Ready to save. This is the exact draft:\n\n' + show(held.draft), draft: held.draft, replyToId: held.replyToId, ready: true };
      const saved = await save(held.draft, held.id);
      if (!saved) return { reply: 'The mailbox did not confirm the draft was saved. Say "save it" to try again.', draft: held.draft };
      await drop();
      return { reply: 'Saved to your Drafts. I did not send it.', saved: true };
    }
  }

  const address = await mailbox();
  let replyToId = starting ? null : held.replyToId;
  if (starting && (REPLY.test(text) || ID.test(text))) {
    const found = await findOriginal(text, { env, fetchImpl, mailbox: address }).catch(error => {
      throw error instanceof ExposedError ? error : new ExposedError(error?.mailError ? error.message : 'Your mailbox could not be read right now. Nothing was saved. Try again shortly.');
    });
    if (found.ask) return { reply: found.ask };
    replyToId = found.id;
  }
  const { people, unclear } = namedPeople(text, await contacts(address).catch(() => []));
  const { model, ...draft } = await composeEmail({ instruction: text, ...(replyToId && { replyToId }), ...(!starting && { draft: held.draft }) }, { env, fetchImpl, openStore, mailbox: address, senderName, people });
  let kept = false;
  // A new ID for every version: saving the same version twice is one draft, and a changed version is never mistaken for the old one.
  try { await store.setJSON(key, { draft, replyToId, mailbox: address, id: randomUUID(), at: now() }, {}); kept = true; } catch { /* said below */ }
  return { reply: (starting ? 'Here is a draft. Nothing is saved yet.' : 'Here is the new version. Nothing is saved yet.') + '\n\n' + show(draft) + '\n\n' +
    (unclear && !draft.to ? 'I know more than one: ' + unclear.join(', ') + '. Which one? ' : '') + (kept ? HOWTO : 'I cannot hold this draft right now, so copy it if you need it.'), draft, replyToId };
}
