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
import { detectIntent } from './jose-desk.mjs';
import { emailFields, isEmailDraftStart, matchContacts } from './jose-task.mjs';

export const HOLD_MS = 30 * 60000;
export const draftKey = (...parts) => 'mail/draft-chat/' + createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40);

// A message ID in the text: INBOX:7:10. A folder name with spaces has to be in quotes, or the words before it would be taken as part of it.
const ID = /(?:^|\s)([A-Za-z][\w./-]{0,80}:\d{1,20}:\d{1,10})(?=$|[\s.,!?])|["']([A-Za-z][\w./ -]{0,80}:\d{1,20}:\d{1,10})["']/;
const REPLY = /\b(?:draft|write|compose|prepare|start)\b[^.?!]{0,30}?\b(?:reply|response|answer)\b(?=\s+(?:to|for|back)\b|[\s.]*$)|^\s*(?:(?:please|can you|jose)[,\s]+)*reply to\b/i;
// "Save the email to my inbox" has the words of a new request too, but it is about the draft that is there.
export const startsDraft = text => !asksToSave(text) && (isEmailDraftStart(text) || (REPLY.test(text) && !/\b(?:change[- ]?orders?|proposal|texts?|text message|sms)\b/i.test(text)));
const EASY = "(?:(?:ok(?:ay)?|yes|yeah|yep|sure|please|great|perfect|good|that'?s good|looks good)[,.!\\s]+)*";
const THANKS = "(?:[,\\s]+(?:please|thanks?(?: you)?))*[.!\\s]*$";
// Named: the words say it is about the draft. Bare: they only make sense as an answer to the draft just shown.
const SAVE_NAMED = new RegExp('^\\s*' + EASY + "save (?:(?:it|that|this) (?:to|in|as)(?: my| a)? drafts?|(?:the|this|that|my) (?:draft|email)(?: (?:to|in)(?: my)? drafts?)?|(?:to|in)(?: my)? drafts?)" + THANKS, 'i');
const SAVE_BARE = new RegExp('^\\s*' + EASY + "(?:save(?: it| that| this)?|looks good|sounds good|perfect|approved?|confirm(?:ed)?|yes|yep|yeah|do it|go ahead)" + THANKS, 'i');
// The same in freer words: "save it in a2z inbox drafts", "put that in my drafts folder". Every word must belong to such a request, so
// "save it in the Oak St folder" is not one. Other verbs than save need the word draft: "put it in an email" and "send it to Sam" save nothing.
const SAVE_WORDS = new Set("it that this the my our a an as to in into on under inside of for me email e-mail mail draft drafts draft's a2z inbox mailbox box folder app account outlook gmail please thanks thank you now".split(' '));
const LEAD = /^(?:(?:ok(?:ay)?|yes|yeah|yep|sure|please|great|perfect|good|looks good|now|jose|donut|can you|could you|go ahead and|just)[,.!\s]+)*/i;
export function asksToSave(text) {
  const plain = String(text).trim();
  if (plain.length > 120) return false;
  const [verb, ...words] = plain.replace(LEAD, '').toLowerCase().replace(/[^a-z0-9'\s-]+/g, ' ').trim().split(/\s+/);
  if (!['save', 'store', 'put', 'move', 'add', 'send'].includes(verb) || !words.length || !words.every(word => SAVE_WORDS.has(word))) return false;
  return words.some(word => /^drafts?$/.test(word)) || (verb === 'save' && words.some(word => /^(?:e-?mail|inbox|mailbox)$/.test(word)));
}
const unsureAboutSaving = text => text.length <= 160 && !QUESTION.test(text) && !/\b(?:routine|remember)\b/i.test(text) && !detectIntent(text) &&
  (/^(?:save|store|put|move|keep)\b/i.test(text.trim().replace(LEAD, '')) || (/\b(?:drafts?|inbox|mailbox)\b/i.test(text) && text.trim().split(/\s+/).length <= 10));
const DROP_NAMED = /^\s*(?:ok(?:ay)?[,\s]+)?(?:cancel|forget|drop|discard|delete) (?:the|this|that|my) (?:draft|email)[.!\s]*$/i;
const DROP_BARE = /^\s*(?:ok(?:ay)?[,\s]+)?(?:cancel(?: it| that)?|never ?mind|forget it|drop it|discard(?: it)?|delete it|no thanks?)[.!\s]*$/i;
const SEND = /^\s*(?:(?:ok(?:ay)?|yes|please|now|go ahead and|can you)[,\s]+)*send (?:it|that|this|the (?:draft|email))\b/i;
const QUESTION = /^\s*(?:what|who|whose|which|when|where|why|how|is|are|was|were|do|does|did|has|have|list|show|find|search|check|look|pull|open|status)\b/i;
// A change names the draft or a part of it, or (right after the draft was shown) starts with an editing word.
const AIMED = /\b(?:(?:the|this|that|my) (?:draft|e-?mail|subject|body|wording|greeting|tone|message|sign-?off)|subject line|(?:make|keep) it|(?:first|second|last) (?:line|sentence|paragraph))\b/i;
const EDIT = /^\s*(?:(?:ok(?:ay)?|and|also|now|please|can you|could you|no|but|actually|then|instead)[,\s]+)*(?:shorten|shorter|longer|add|remove|take out|leave out|change|replace|mention|include|say|sign|cc|copy|translate|use|be|more|less|start with|end with|address it to|thank (?:him|her|them)|apologi[sz]e|in (?:spanish|english)|(?:tell|ask) (?:him|her|them)|don'?t (?:say|mention|include)|fix|reword|rewrite|rephrase)\b/i;

const show = draft => ['To: ' + (draft.to || '(not set, tell me the address)'), ...(draft.cc ? ['Cc: ' + draft.cc] : []), 'Subject: ' + (draft.subject || '(none)'), '', draft.body].join('\n');
const HOWTO = 'Tell me what to change, or say "save it" to put it in your Drafts. I never send email.';

// "Reply to Sam's email about the permit" names no ID. Look for it in the latest mail, and say so when it is not clear which one is meant.
async function findOriginal(text, { env, fetchImpl, mailbox }) {
  const match = ID.exec(text), id = match?.[1] || match?.[2]?.trim();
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
// options: { env, fetchImpl, openStore, key, mailbox(), contacts(), senderName, save(draft, id)?, plainYes } plainYes=false: a Desk change waits for its answer,
// so a bare "yes", "looks good" or "cancel" is for that. Only words that name the draft reach it.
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
    const bare = plainYes && held.shown !== false; // the draft was the last thing shown
    const saving = SAVE_NAMED.test(text) || asksToSave(text) || (bare && SAVE_BARE.test(text));
    const dropping = DROP_NAMED.test(text) || (bare && DROP_BARE.test(text)), sending = SEND.test(text);
    const aimed = AIMED.test(text);
    const changing = text.length <= 2000 && !QUESTION.test(text) && (aimed || (bare && EDIT.test(text) && !detectIntent(text)));
    if (!saving && !dropping && !sending && !changing) {
      if (bare && held.asked && /^\s*(?:no|nope|not yet|don'?t)(?:[,\s]+(?:thanks?|thank you|not yet|don'?t))*[.!\s]*$/i.test(text)) {
        return { reply: 'Okay, not saved. The draft is still open. Tell me what to change, or say "drop it".', draft: held.draft };
      }
      // It may be about the draft just shown, but that is not certain: ask, never guess. A plain "yes" then saves it.
      if (bare && unsureAboutSaving(text)) {
        try { await store.setJSON(key, { ...held, asked: true }, {}); } catch { /* "yes" still works: the draft is held */ }
        return { reply: 'Do you want me to save this draft in your A2Z email Drafts?\n\n' + show(held.draft) + '\n\nSay yes or no.', draft: held.draft };
      }
      // Something else is being talked about now. The draft stays open, but a bare "yes" no longer means the draft.
      if (held.shown !== false) try { await store.setJSON(key, { ...held, shown: false }, {}); } catch { /* the draft may be gone; nothing is saved by it */ }
      return null;
    }
    if (dropping) { await drop(); return { reply: 'Okay, I dropped the draft. Nothing was saved.' }; }
    if ((await mailbox()) !== held.mailbox) { await drop(); return { reply: 'That draft was for another mailbox, so I dropped it. Tell me what to write.' }; }
    if (sending && !saving) return { reply: 'I never send email. Say "save it" and I will put it in your Drafts, then you send it from the Inbox.', draft: held.draft };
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
