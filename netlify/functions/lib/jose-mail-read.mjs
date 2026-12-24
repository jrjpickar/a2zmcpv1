// Reading email on a call: "any new emails?", "read the second one", "what does the email from Lacy say?", "keep going".
// It uses plain rules, no model, so text inside an email is only ever read out and can never act as an instruction.
// The mailbox is always the signed-in person's own (deps.mailbox()). Nothing here writes, sends, or marks mail.
import { ExposedError } from './http.mjs';
import { mailFeed } from './mail-feed.mjs';

const LOOK = 25; // newest messages looked at per question
const SAY = 3; // messages named per answer
const CHUNK = 600; // characters of one email read out at a time

const MAIL = /\b(?:e-?mails?|inbox|mailbox)\b/i;
const MANY = /\b(?:e-?mails|inbox|mailbox)\b/i;
const ASK = /\b(?:read|check|show|list|pull|search|find|look|open|see|access|get|got|any|anything|new|unread|latest|last|recent|newest|what|what'?s|which|who|how many|have|did|is there|are there|tell me|from)\b/i;
const LEAD = String.raw`^\s*(?:(?:hey|hi|ok(?:ay)?|so|now|alright|and|please|just|jose)[,\s]+)*(?:(?:can|could|would|will) you\s+|(?:i|we) (?:need|want)(?: you)? to\s+|i'?d like (?:you )?to\s+|let'?s\s+|help me\s+)?(?:please\s+|just\s+)*`;
const WRITE = new RegExp(LEAD + String.raw`(?:draft|write|compose|prepare|create|put together|start|send|reply|respond|answer|forward|e-?mail(?!\s+from\b)|save|remember|forget|delete|archive)\b`, 'i');
// Someone's address, a draft, or company email numbers belong to other parts of Jose.
const OTHER = /\be-?mail address(?:es)?\b|\be-?mail (?:for|of)\b|\ban(?:other)? e-?mail\b(?:\s+\w+)?\s+to\b|\bdrafts?\b|\bhow many e-?mails?\b.*\b(?:sent|received|month|week|year)\b/i;

const ORDINAL = { first: 0, one: 0, 1: 0, '1st': 0, second: 1, two: 1, 2: 1, '2nd': 1, third: 2, three: 2, 3: 2, '3rd': 2 };
const FOLLOW = String.raw`^\s*(?:(?:ok(?:ay)?|yes|yeah|sure|please|and|now|jose|can you|could you)[,\s]+)*`;
const PICK = new RegExp(FOLLOW + String.raw`(?:(?:read|open|play)\s+(?:me\s+)?|what(?:'s| is| does)\s+)?(?:the\s+)?(?:e-?mail\s+)?(?:number\s+)?(first|second|third|one|two|three|1st|2nd|3rd|[123])(?:\s+(?:one|e-?mail))?(?:\s+(?:say|about))?(?:\s+(?:to me|please))?[.!?\s]*$`, 'i');
const THAT = new RegExp(FOLLOW + String.raw`(?:(?:read|open)\s+(?:me\s+)?(?:it|that|that one|this one|the e-?mail|that e-?mail)|what does (?:it|that(?: one)?) say)(?:\s+(?:to me|out loud|please))*[.!?\s]*$`, 'i');
const MORE = new RegExp(FOLLOW + String.raw`(?:keep (?:going|reading)|continue|go on|read (?:the rest|more)|the rest|more|next(?: one| e-?mail| ones)?|what else|any(?:thing)? (?:more|else))[.!?\s]*$`, 'i');

const straight = text => String(text || '').replace(/[‘’]/g, "'").trim();

export function isMailFollowUp(text, task) {
  if (task?.action !== 'read_email') return false;
  const t = straight(text);
  return PICK.test(t) || THAT.test(t) || MORE.test(t);
}

// draftOpen: words such as "the email" then belong to the draft, so only a clear question about the inbox counts.
export function isMailRead(text, { draftOpen = false } = {}) {
  const t = straight(text);
  return MAIL.test(t) && ASK.test(t) && !WRITE.test(t) && !OTHER.test(t) && (!draftOpen || MANY.test(t));
}

const WHEN = /\b(?:today|yesterday|this (?:morning|afternoon|week|month)|last (?:night|week|month)|recently|lately)\b/gi;
export function mailQuestion(text) {
  const t = straight(text).replace(/[?.!]+$/, '');
  const tidy = value => (value || '').replace(WHEN, '').replace(/^(?:the|my)\s+/i, '').replace(/\s+(?:say|says|yet|please)$/i, '').replace(/[,\s]+$/, '').trim();
  const sender = tidy(/\bfrom\s+(.+?)(?=\s+(?:about|regarding|on the subject)\b|$)/i.exec(t)?.[1]) ||
    tidy(/\bdid\s+(?!you\b|i\b|we\b|they\b|anyone\b|anybody\b|someone\b)(.+?)\s+(?:e-?mail|send|reply|write)\b/i.exec(t)?.[1]);
  return {
    sender: /^(?:me|us|inbox|mailbox|(?:my\s+)?e-?mails?|anyone|anybody|)$/i.test(sender) ? '' : sender,
    topic: tidy(/\b(?:about|regarding)\s+(.+?)(?=\s+from\b|$)/i.exec(t)?.[1]),
    unread: /\b(?:unread|new)\b/i.test(t),
    day: /\b(?:today|this morning|this afternoon)\b/i.test(t) ? 'today' : /\b(?:yesterday|last night)\b/i.test(t) ? 'yesterday' : null,
    // One email asked for by name: read it out instead of listing.
    open: /\b(?:read|open)\b[^?.!]*\be-?mail\b/i.test(t) || /\bwhat (?:does|did)\b[^?.!]*\be-?mail\b[^?.!]*\bsay\b/i.test(t) || /\bwhat(?:'s| is) (?:the|my) (?:latest|last|newest|most recent) e-?mail\b/i.test(t),
  };
}

const PACIFIC = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayOf = value => { const ms = typeof value === 'number' ? value : Date.parse(value || ''); return Number.isNaN(ms) ? '' : PACIFIC.format(ms); };
const plain = value => String(value || '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
const cut = (text, max) => (text.length > max ? text.slice(0, max).replace(/\s+\S*$/, '') : text);

export function senderName(from) {
  const text = plain(from), name = text.replace(/<[^>]*>/g, '').replace(/"/g, '').trim();
  return cut(name || text.replace(/[<>]/g, ''), 60) || 'an unknown sender';
}
export const subjectLine = subject => cut(plain(subject).replace(/^(?:(?:re|fwd?|aw)\s*:\s*)+/i, ''), 90) || 'no subject';

// The part worth hearing: no HTML, no web addresses, no quoted thread below the reply.
export function spokenBody(body) {
  let text = String(body || '');
  if (/<(?:html|body|div|p|br|table)\b/i.test(text)) {
    text = text.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<(?:br|\/p|\/div|\/tr)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0?39;/g, "'").replace(/&amp;/gi, '&');
  }
  const own = text.split(/^\s*(?:On\b.{5,200}\bwrote:|-{2,}\s*Original Message\s*-{2,}|_{10,}|From:\s.+\r?\n\s*(?:Sent|Date|To):)/im)[0];
  const lines = value => value.split('\n').filter(line => !/^\s*>/.test(line)).join('\n');
  const clean = value => plain(lines(value).replace(/\(?<?https?:\/\/\S+>?\)?/gi, ' (link) ')).replace(/(?:\(link\)\s*){2,}/g, '(link) ');
  return clean(own) || clean(text);
}

function chunkFrom(text, offset) {
  const rest = text.slice(offset);
  if (rest.length <= CHUNK) return { say: rest, next: null };
  const part = rest.slice(0, CHUNK);
  const stop = Math.max(part.lastIndexOf('. '), part.lastIndexOf('? '), part.lastIndexOf('! '));
  const end = stop > CHUNK / 2 ? stop + 1 : part.lastIndexOf(' ') > 0 ? part.lastIndexOf(' ') : CHUNK;
  return { say: rest.slice(0, end), next: offset + end + (rest[end] === ' ' ? 1 : 0) };
}

const matches = (message, q, now) => {
  const has = (value, words) => { const v = plain(value).toLowerCase(); return words.toLowerCase().split(/\s+/).filter(Boolean).every(word => v.includes(word)); };
  return (!q.sender || has(message.from, q.sender)) && (!q.topic || has(message.subject, q.topic)) && (!q.unread || message.unread) &&
    (!q.day || dayOf(message.date) === dayOf(q.day === 'today' ? now : now - 86400000));
};
const describe = q => [q.unread && 'unread', 'email', q.sender && 'from ' + q.sender, q.topic && 'about ' + q.topic, q.day && (q.day === 'today' ? 'today' : 'yesterday')].filter(Boolean).join(' ');

// Returns { answer, task, source, private }. private: the words came from a mailbox, so they stay out of the call trace and review.
export async function mailReadTurn(text, deps, task) {
  const { env, access, fetchImpl, now = Date.now() } = deps;
  const done = (answer, next = null) => ({ answer, task: next, source: 'email', private: true });
  if (!access?.mailbox) return done("This sign-in doesn't have mailbox access. An admin can turn on Their mailbox for you in Admin, People. Then start a new call.");
  const token = env.MCP_MAIL_TOKEN?.trim();
  if (!token) return done("Email isn't connected on this server, so I can't read it from here.");
  const keep = mail => ({ action: 'read_email', mail, updatedAt: now });
  try {
    deps.onWait?.('Checking your email.');
    const mailbox = await deps.mailbox();
    const who = mailbox || 'shared';
    const list = items => {
      const names = ['One', 'Two', 'Three'];
      return items.slice(0, SAY).map((item, i) => names[i] + ', from ' + item.from + ': ' + item.subject + '.').join(' ');
    };
    const read = async (mail, index, offset = 0) => {
      const item = mail.items[index];
      const message = await mailFeed('message', { token, fetchImpl, mailbox, query: { id: item.id } });
      if (typeof message?.body !== 'string') return done('The mailbox did not return a readable message.', keep(mail));
      const { say, next } = chunkFrom(spokenBody(message.body), offset);
      const lead = offset ? '' : 'From ' + item.from + ', ' + item.subject + '. ';
      return done(lead + (say || 'It has no text I can read. It may be a picture or an attachment.') + (next === null ? '' : ' There is more. Say keep going.'), keep({ ...mail, index, offset: next }));
    };

    if (isMailFollowUp(text, task)) {
      const mail = task.mail, t = straight(text);
      if (mail.owner !== who) return done('That list was for another mailbox, so I dropped it. Ask me to check your email.');
      const pick = PICK.exec(t)?.[1]?.toLowerCase();
      if (pick !== undefined) {
        const index = mail.start + ORDINAL[pick];
        return mail.items[index] ? await read(mail, index) : done("I didn't list that many. Which one?", keep(mail));
      }
      if (THAT.test(t)) return await read(mail, mail.index ?? mail.start);
      if (mail.offset && !/\b(?:next|else)\b/i.test(t)) return await read(mail, mail.index, mail.offset);
      if (mail.index != null && /\bnext\b/i.test(t)) return mail.items[mail.index + 1] ? await read(mail, mail.index + 1) : done('That was the last one on this list.', keep(mail));
      const start = mail.start + SAY;
      if (!mail.items[start]) return done('That was the last one on this list.', keep(mail));
      return done(list(mail.items.slice(start)) + ' Which one should I read?', keep({ ...mail, start, index: null, offset: null }));
    }

    const q = mailQuestion(text);
    const page = await mailFeed('messages', { token, fetchImpl, mailbox, query: { folder: 'INBOX', view: 'full', limit: LOOK } });
    if (!Array.isArray(page?.messages)) return done("The mailbox sent something I can't read, so I can't say what is in it. Try again shortly.");
    const messages = page.messages.map(m => ({ id: m.id, from: senderName(m.from), subject: subjectLine(m.subject), date: m.date, raw: m, unread: Array.isArray(m.flags) && !m.flags.some(flag => /^\\?seen$/i.test(flag)) }));
    const found = messages.filter(m => matches({ ...m, from: m.raw.from, subject: m.raw.subject }, q, now));
    const scope = page.hasMore ? ' I looked at the newest ' + messages.length + ' in your inbox. Older mail is not included.' : '';
    if (!found.length) return done('I found no ' + describe(q) + '.' + (scope || ' That is your whole inbox.'));
    const mail = { owner: who, items: found.slice(0, 12).map(({ id, from, subject }) => ({ id, from, subject })), start: 0, index: null, offset: null };
    if (q.open) return await read(mail, 0);
    const plural = found.length === 1 ? '' : 's';
    const count = 'I found ' + found.length + ' ' + describe(q).replace(/\bemail\b/, 'email' + plural) + (page.hasMore ? ' in your newest ' + messages.length : '') + '. ';
    return done(count + (found.length > SAY ? 'The newest ' + SAY + ': ' : '') + list(mail.items) + (found.length === 1 ? ' Want me to read it? Say read it.' : ' Which one should I read?' + (found.length > SAY ? ' Or say more.' : '')), keep(mail));
  } catch (error) {
    if (error?.retryAfter) return done('The mailbox is busy. Try again in about a minute.', task?.action === 'read_email' ? task : null);
    if (error instanceof ExposedError || error?.mailError) return done("I can't read your email. " + error.message);
    return done("The mailbox didn't answer, so I can't say what is in it. Try again in a moment.", task?.action === 'read_email' ? task : null);
  }
}
