// Jose's improvement loop: catch calls that went wrong, keep a masked copy, and give a person a short list to fix.
//
// Kept: per-day counts, and for flagged turns only, the last few lines of the call with names, addresses, numbers and dictated
// messages masked. Never kept: audio, the caller, record IDs, or the words of a call that went fine.
// Retention: 14 days, in the shared memory store. Nothing here changes prompts, models, code or permissions. A person reads the
// list, fixes the cause and adds the call to test/fixtures/jose-calls.json. Contacts are the one thing Jose learns by himself,
// and only after the caller says yes.
import { createHash, randomUUID } from 'node:crypto';
import { openJarvisStore } from './jarvis-store.mjs';
import { update } from './jarvis-memory.mjs';
import { nameKey } from './jose-task.mjs';

export const KEEP_DAYS = 14;
const MAX_MISSES = 60;
const WRITE_MS = 1500;
export const MISS_KINDS = { repeat_question: 'Jose asked the same thing twice', caller_repeat: 'The caller had to repeat themselves', quit_mid_task: 'The call ended with a task unfinished',
  cut_me_off: 'Jose cut the caller off', wrong_name: 'Wrong name', wrong_job: 'Wrong job', wrong_system: 'Looked in the wrong place', too_slow: 'Too slow', other: 'Marked wrong by the caller' };
export const COUNTS = ['calls', 'tasksStarted', 'tasksFinished', 'repeatQuestions', 'wrongAnswers'];
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);
export const reviewKey = day => 'jose/review/' + day;
const emptyDay = () => ({ version: 1, counts: {}, misses: [] });
const open = ({ env, openStore }) => (openStore ? openStore() : openJarvisStore(env));

// ---------- masking ----------
const KEEP_WORDS = new Set(('i jose a2z yes no ok okay the a an and or but to for from at on in of it is was what which who when where how why can could would will please draft write send '
  + 'email call job jobs desk estimating dispatch board slack drive google proposal proposals change order orders estimate cost sheet takeoff status monday tuesday wednesday thursday friday saturday sunday '
  + 'january february march april may june july august september october november december today tomorrow yesterday this that these those my your our his her their me you him them us').split(' '));
const NOT_A_NAME = '(?!(?:me|us|you|him|her|them|it|this|that|these|those|the|a|an|my|our|your|all|any|today|tomorrow|yesterday|last|next|now|be|do|get|see|draft|write|send|make|create|look|find|check|call|pull|add|start|use|go|say|save|cancel|type)\\b)';
export function maskText(text, names = []) {
  let t = String(text || '').slice(0, 500);
  t = t.replace(/I heard "[^"]*"/g, 'I heard "[words]"').replace(/\b(saying|say|tell (?:him|her|them)(?: that)?|it should say|the message is|about|regarding)\s+(?!cancel\b|confirm\b).+$/is, '$1 [message]')
    .replace(/(I'll save a draft to )[\s\S]+?(\. It stays in Drafts)/i, '$1[name] ([email]): [message]$2')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]').replace(/@?\b(?:[a-z\d-]+\.)+(?:com|net|org|biz|us|co|io|info|gov|edu)\b/gi, '[company site]')
    .replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, '[phone]')
    .replace(/\b\d{1,6}\s+(?:[NSEW]\.?\s+|north\s+|south\s+|east\s+|west\s+)?(?:[\p{L}\d'.-]+\s+){1,4}?(?:street|st|avenue|ave|boulevard|blvd|road|rd|drive|dr|lane|ln|court|ct|place|pl|highway|hwy|way|parkway|pkwy|circle|cir|terrace|ter)\b\.?/giu, '[address]')
    .replace(/\$?\d[\d,.]*\d|\$\d/g, '[number]');
  for (const name of names.filter(item => nameKey(item).length > 2).sort((a, b) => b.length - a.length).slice(0, 400)) {
    t = t.replace(new RegExp('(?<![\\p{L}\\p{N}])' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+') + '(?![\\p{L}\\p{N}])', 'giu'), '[name]');
  }
  // Speech arrives with or without capitals, so the words after "to", "for" and "from" are masked by position as well.
  t = t.replace(new RegExp('\\b(to|for|from|named|with|of|on|at|by)\\s+' + NOT_A_NAME + "[\\p{L}][\\p{L}.'-]*(?:\\s+(?!(?:at|about|saying|that|and|or|like|is|was|in|on)\\b)[\\p{L}][\\p{L}.'-]*){0,3}", 'giu'), '$1 [name]');
  t = t.replace(/(?<![\p{L}[])\p{Lu}[\p{L}'-]*/gu, (word, at, all) => {
    const starts = at === 0 || /[.!?"]\s*$/.test(all.slice(0, at));
    return KEEP_WORDS.has(word.toLowerCase()) || (starts && /^\p{Lu}\p{Ll}*(?:'\p{Ll}+)?$/u.test(word) && !/^\s+\p{Lu}/u.test(all.slice(at + word.length))) ? word : '[name]';
  });
  return t.replace(/\[name\](?:[\s.,]+\[name\])+/g, '[name]').replace(/\s+/g, ' ').trim().slice(0, 300);
}

// A bare reply inside the email task is a name, an address or the message itself, with nothing around it to recognize it by.
export function maskReply(text, awaiting, names = []) {
  if (/^\s*(?:cancel|confirm|yes|no|never ?mind|stop)\b[.!\s]*$/i.test(text)) return text;
  const masked = maskText(text, names);
  if (/\[(?:name|email|company site|message)\]/.test(masked) || /\b(?:draft|write|e-?mail|dispatch|jobs?|proposals?)\b/i.test(masked)) return awaiting === 'body' ? '[message]' : masked;
  return awaiting === 'body' ? '[message]' : '[name or address]';
}

// ---------- catching ----------
const said = text => createHash('sha256').update(nameKey(text)).digest('hex').slice(0, 16);
// Did the caller just say the same thing again? Short replies ("yes", "confirm", "two") are normal and do not count.
export const repeatsCaller = (text, last) => nameKey(text).split(' ').length >= 3 && Boolean(last) && said(text) === last;
export const heardKey = said;
const isAsk = answer => /\?(?:\s*Give me[^?]*)?\s*$|\bGive me (?:the|a)\b[^.]*\.?(?:\s*|[^?]*awarded jobs\.)$/i.test(String(answer || '').trim());
// Outside the email task (which words its own second try) an identical question is reworded once with what Jose heard.
export function avoidRepeat(answer, last, heard) {
  if (!last || answer !== last || !isAsk(answer)) return { answer, repeated: false };
  return { repeated: true, answer: 'I heard "' + String(heard || '').replace(/[.!?\s]+$/, '').slice(0, 80) + '", but I still can\'t place it. ' +
    'Give me a job name or street address, say it another way, or say cancel.' };
}
export const addTrace = (trace, you, jose, names) => [...(trace || []), { you: maskText(you, names), jose: maskText(jose, names) }].slice(-5);

// ---------- storing ----------
// Best effort with a short cap: a slow or missing store never delays or breaks a call.
export async function recordCall(ctx, { counts = {}, miss = null, now = Date.now() }) {
  const work = (async () => {
    const store = await open(ctx);
    let created = false;
    await update(store, reviewKey(dayOf(now)), () => { created = true; return emptyDay(); }, data => {
      for (const [name, value] of Object.entries(counts)) if (COUNTS.includes(name) && value) data.counts[name] = (data.counts[name] || 0) + value;
      if (miss && Object.hasOwn(MISS_KINDS, miss.kind)) {
        data.misses = [...data.misses, { id: randomUUID(), at: new Date(now).toISOString(), kind: miss.kind, turns: (miss.turns || []).slice(-5), ...(miss.note ? { note: maskText(miss.note) } : {}) }].slice(-MAX_MISSES);
      }
    });
    if (created) await purge(store, now);
  })();
  let timer;
  try { await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('slow store')), WRITE_MS); })]); return true; }
  catch { work.catch(() => {}); return false; }
  finally { clearTimeout(timer); }
}
// Days past retention, far enough back to cover a quiet month.
async function purge(store, now) {
  await Promise.all(Array.from({ length: 30 }, (_, i) => store.delete(reviewKey(dayOf(now - (KEEP_DAYS + i) * 86400000)))));
}

// ---------- reviewing ----------
const total = days => Object.fromEntries(COUNTS.map(name => [name, days.reduce((sum, day) => sum + (day.counts[name] || 0), 0)]));
export async function reviewCalls(ctx, { now = Date.now() } = {}) {
  const store = await open(ctx);
  const read = async back => ({ ...emptyDay(), ...(await store.getWithMetadata(reviewKey(dayOf(now - back * 86400000)), { type: 'json' }))?.data });
  const days = await Promise.all(Array.from({ length: KEEP_DAYS }, (_, i) => read(i)));
  const [week, before] = [days.slice(0, 7), days.slice(7)];
  const misses = week.flatMap(day => day.misses).sort((a, b) => b.at.localeCompare(a.at));
  const groups = Object.entries(Object.groupBy ? Object.groupBy(misses, miss => miss.kind) : misses.reduce((all, miss) => ({ ...all, [miss.kind]: [...(all[miss.kind] || []), miss] }), {}))
    .map(([kind, items]) => ({ kind, label: MISS_KINDS[kind], count: items.length, before: before.reduce((sum, day) => sum + day.misses.filter(miss => miss.kind === kind).length, 0), examples: items.slice(0, 3) }))
    .sort((a, b) => b.count - a.count);
  return { from: dayOf(now - 6 * 86400000), to: dayOf(now), keepDays: KEEP_DAYS, thisWeek: total(week), lastWeek: total(before), groups };
}
export async function dismissMiss(ctx, id, { now = Date.now() } = {}) {
  const store = await open(ctx);
  for (let i = 0; i < KEEP_DAYS; i++) {
    const key = reviewKey(dayOf(now - i * 86400000));
    if (!(await store.getWithMetadata(key, { type: 'json' }))?.data?.misses?.some(miss => miss.id === id)) continue;
    await update(store, key, emptyDay, data => { data.misses = data.misses.filter(miss => miss.id !== id); });
    return true;
  }
  return false;
}
export function reviewText(review) {
  const { thisWeek: a, lastWeek: b } = review;
  const line = (label, now, was) => label + ': ' + now + ' (week before: ' + was + ')';
  return ['*Jose weekly review* ' + review.from + ' to ' + review.to, line('Calls', a.calls, b.calls),
    line('Tasks finished', a.tasksFinished + ' of ' + a.tasksStarted, b.tasksFinished + ' of ' + b.tasksStarted),
    line('Repeated questions', a.repeatQuestions, b.repeatQuestions), line('Wrong answers marked', a.wrongAnswers, b.wrongAnswers),
    ...(review.groups.length ? ['Top misses:', ...review.groups.slice(0, 5).map((group, i) => (i + 1) + '. ' + group.label + ': ' + group.count)] : ['No misses were caught this week.'])].join('\n');
}

// ---------- contacts Jose may remember ----------
const contactsKey = user => 'jose/contacts/' + createHash('sha256').update(String(user)).digest('hex').slice(0, 32);
export async function savedContacts(ctx, user) {
  const data = (await (await open(ctx)).getWithMetadata(contactsKey(user), { type: 'json' }))?.data;
  return Array.isArray(data?.contacts) ? data.contacts : [];
}
export async function saveContact(ctx, user, { name, email }, now = Date.now()) {
  await update(await open(ctx), contactsKey(user), () => ({ version: 1, contacts: [] }), data => {
    data.contacts = [...data.contacts.filter(item => nameKey(item.name) !== nameKey(name)), { name, email, at: new Date(now).toISOString() }].slice(-100);
  });
}
export async function forgetContact(ctx, user, name) {
  let removed = false;
  await update(await open(ctx), contactsKey(user), () => ({ version: 1, contacts: [] }), data => {
    const kept = data.contacts.filter(item => nameKey(item.name) !== nameKey(name));
    removed = kept.length < data.contacts.length;
    if (!removed) return false;
    data.contacts = kept;
  });
  return removed;
}
