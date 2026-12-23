// Sorts mail by what needs a person, with rules only (no model call): a requested action, a deadline, money, a customer waiting.
// Newsletters, automated notices and repeats of one thread are taken out of the way, but always counted, and anything hidden
// that may still matter is named. Shared by the mail summary, the Email agent (app and Slack) and the email briefing.

// "RE: Fwd: Harbor Plaza " -> { base: 'harbor plaza', reply: true }
function cleanSubject(subject) {
  const text = String(subject || '').slice(0, 1000).trim();
  const base = text.replace(/^(?:(?:re|fw|fwd)\s*(?:\[\d+\])?\s*:\s*)+/i, '');
  return { base: base.replace(/\s+/g, ' ').trim().toLowerCase(), reply: base !== text };
}

const list = value => (value || '').toLowerCase().split(',').map(item => item.trim()).filter(Boolean);
const addressOf = from => { const text = String(from || '').slice(0, 1000).toLowerCase(); return /[\w.!#$%&'*+/=?^_`{|}~-]+@[\w.-]+/.exec(text)?.[0] || text.trim(); };

const SIGNALS = {
  action: /\b(?:please (?:send|confirm|sign|review|call|advise|provide|submit|reply|respond|approve|let (?:me|us) know)|(?:can|could|would|will) you\b|need(?:s|ed)? (?:your|you|a|the|this|to)\b|action (?:required|needed)|approval|signature|sign (?:and return|here|the)|let (?:me|us) know|rfi|change order|walk ?through|site visit)/i,
  deadline: /\b(?:due|deadline|no later than|asap|urgent|by (?:eod|end of day|noon|today|tomorrow|mon|tues|wednes|thurs|fri|satur|sun)|by \d{1,2}(?::\d{2})?\s?[ap]\.?m|by \d{1,2}\/\d{1,2}|expir(?:es|ing)|final notice)/i,
  money: /(?:\$\s?\d|\b(?:invoice|payment|past due|overdue|remittance|retention|retainage|lien|deposit|balance|purchase order|pay app(?:lication)?)\b)/i,
  customer: /\b(?:invit(?:ation|ed|e) to bid|bid (?:invit\w*|request|due|date)|itb|rfp|rfq|quote|proposal|estimate|pricing|addend(?:um|a)|following up|follow up|still waiting|any update|have(?:n't| not) heard|crew|schedule)\b/i,
};
export const signalsOf = ({ subject = '', text = '' }) => Object.keys(SIGNALS).filter(name => SIGNALS[name].test(subject + '\n' + text));

// Automated mail that a person still has to see: bid platforms, billing and e-sign systems write from no-reply addresses.
const MATTERS = /\b(?:invit(?:ation|ed|e) to bid|bid (?:invit\w*|request|due|date)|itb|rfp|rfq|rfi|addend(?:um|a)|change order|past due|overdue|unpaid|payment (?:failed|due|declined|overdue)|final notice|lien|action (?:required|needed)|(?:signature|sign) (?:required|needed|requested)|requests? your signature|please sign|awaiting your|due (?:today|tomorrow)|deadline|suspen(?:ded|sion)|cancell?ation|insurance (?:expir|certificate))/i;

function noiseReason({ subject, address, headers }) {
  return /^x-spam-(?:flag|status):\s*(?:yes|true)\b/im.test(headers) ? 'Spam'
    : /^(?:list-unsubscribe|list-id):/im.test(headers) ? 'Mailing list'
    : /^auto-submitted:\s*(?!no(?:\s|$))\S/im.test(headers) ? 'Automated message'
    : /^(?:no[._-]?reply|do[._-]?not[._-]?reply|marketing|newsletter|promotions?|notifications?)\b[.@_+-]/i.test(address) ? 'Automated or marketing sender'
    : /^(?:newsletter|receipt|payment confirmation|automated notification)\b/i.test(subject) ? 'Bulk or automated subject'
    : null;
}

export function filterMailbox(messages, env = process.env) {
  const allow = list(env.MAIL_SUMMARY_ALLOWLIST), block = list(env.MAIL_SUMMARY_BLOCKLIST);
  const matches = (entries, address) => entries.some(entry => address === entry || (entry.startsWith('@') && address.endsWith(entry)));
  const included = [], filtered = [];
  for (const message of messages) {
    const address = addressOf(message.from), subject = String(message.subject || '');
    const headers = typeof message.headers === 'string' ? message.headers : '';
    if (matches(allow, address)) { included.push(message); continue; }
    const blocked = matches(block, address);
    const reason = blocked ? 'Blocked sender' : noiseReason({ subject, address, headers });
    if (!reason) { included.push(message); continue; }
    // A newsletter's body is full of "deadline" and "sign up", so for mailing lists only the subject counts.
    const matters = MATTERS.test(subject) || (reason !== 'Mailing list' && MATTERS.test(String(message.text || '').slice(0, 600)));
    if (matters && !blocked && reason !== 'Spam') included.push(message);
    else filtered.push({ subject: subject.slice(0, 300), from: String(message.from || '').toLowerCase().slice(0, 200), reason, ...(matters && { mayMatter: true }) });
  }
  return { included, filtered };
}

// Repeats of one thread become one item: same subject from the same sender, or a reply chain (Re:) with a subject long enough to be its own.
// Nothing is lost: the older messages travel along as earlier[].
// sameSender: never merge two people, for lists where only the newest one is shown.
export function mergeThreads(messages, { sameSender = false } = {}) {
  const groups = new Map();
  for (const message of messages) {
    const { base, reply } = cleanSubject(message.subject);
    const key = base && base.length >= 20 ? base : JSON.stringify([base, addressOf(message.from), base ? '' : groups.size]);
    const same = (groups.get(key) || []).find(group => (!sameSender && (reply || group.reply)) || (group.address && group.address === addressOf(message.from)));
    if (same) { same.messages.push(message); same.reply ||= reply; continue; }
    groups.set(key, [...(groups.get(key) || []), { reply, address: addressOf(message.from), messages: [message] }]);
  }
  const at = message => Date.parse(message.receivedAt || message.date) || 0;
  return [...groups.values()].flat().map(group => {
    const [latest, ...earlier] = group.messages.map((message, index) => ({ message, index })).sort((a, b) => at(b.message) - at(a.message) || a.index - b.index).map(item => item.message);
    return earlier.length ? { ...latest, earlier } : latest;
  });
}

const WEIGHT = { deadline: 4, action: 3, money: 3, customer: 3 };
// messages -> { items, filtered, hidden }. items: needs-a-person first, each with needs: [signal]. hidden: the counts to show.
export function triage(messages, env) {
  const { included, filtered } = filterMailbox(messages, env);
  const items = mergeThreads(included)
    .map((message, index) => {
      const needs = signalsOf({ subject: message.subject, text: [message.text, ...(message.earlier || []).map(item => item.text)].join('\n').slice(0, 6000) });
      return { message: { ...message, needs }, index, rank: needs.reduce((sum, name) => sum + WEIGHT[name], 0) };
    })
    .sort((a, b) => b.rank - a.rank || a.index - b.index).map(item => item.message);
  return { items, filtered, hidden: hiddenCounts(filtered, included.length - items.length) };
}

export function hiddenCounts(filtered, repeats = 0) {
  const count = (...reasons) => filtered.filter(item => reasons.includes(item.reason)).length;
  return { total: filtered.length + repeats, newsletters: count('Mailing list'), automated: count('Automated message', 'Automated or marketing sender', 'Bulk or automated subject'),
    spam: count('Spam'), blocked: count('Blocked sender'), repeats, check: filtered.filter(item => item.mayMatter).map(item => item.subject.slice(0, 120)).slice(0, 5) };
}

// The email app's briefing lists one email in up to six places. needsYou is the short list to lead with: each email once, most pressing first,
// with the reasons it is there. mostImportant loses notices and repeats, which are counted in hidden. Every other list is left as it came.
export function triageBriefing(briefing) {
  if (!briefing || typeof briefing !== 'object' || !Array.isArray(briefing.mostImportant)) return briefing;
  const rows = name => (Array.isArray(briefing[name]) ? briefing[name] : []).filter(row => row && typeof row === 'object');
  const picked = new Map();
  const add = (row, reason, rank) => {
    if (typeof row.subject !== 'string') return;
    const key = cleanSubject(row.subject).base + '|' + addressOf(row.from);
    const held = picked.get(key);
    if (held) { if (!held.why.includes(reason)) held.why.push(reason); held.rank += rank; held.due ||= row.due || null; return; }
    picked.set(key, { id: row.id ?? null, subject: row.subject, from: row.fromName || row.from || null, date: row.date ?? null, due: row.due || null, why: [reason], rank });
  };
  for (const row of rows('deadlinesNext7Days')) if (!row.responded) add(row, row.status === 'missed' ? 'deadline missed' : 'deadline', row.status === 'upcoming' ? 4 : 6);
  for (const row of rows('risks')) add(row, 'risk or payment issue', 4);
  for (const row of rows('unanswered')) add(row, 'waiting for our reply', 3);
  for (const row of rows('followups')) add(row, 'our proposal has no answer', 2);
  // The email app already found a date or a risk in some of them. Those stay, whoever sent them.
  const important = rows('mostImportant').map(row => ({ ...row, text: row.excerpt }));
  const flagged = row => Boolean(row.due) || row.risk?.length > 0;
  const { included: plain, filtered } = filterMailbox(important.filter(row => !flagged(row)), {});
  const included = important.filter(row => flagged(row) || plain.includes(row));
  const kept = mergeThreads(included, { sameSender: true });
  for (const row of kept) if (!row.replied && signalsOf({ subject: row.subject, text: row.excerpt }).length) add(row, 'needs a look', 1);
  const all = [...picked.values()].sort((a, b) => b.rank - a.rank || String(a.due || '9').localeCompare(String(b.due || '9')));
  return { needsYou: all.slice(0, 10).map(({ rank, ...item }) => item), needsYouTotal: all.length, ...briefing,
    mostImportant: kept.map(({ text, earlier, ...row }) => ({ ...row, ...(earlier && { repeats: earlier.length }) })), hidden: hiddenCounts(filtered, included.length - kept.length) };
}
