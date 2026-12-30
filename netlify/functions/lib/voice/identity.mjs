// "Who am I" and "what can I access" answered from the verified sign-in, with no model and no report.
//
// Pure functions, no I/O. The answer must never claim more than capabilities() allows, so Desk writes use the
// narrower who.deskAccess (the admin flag narrowed by the directory), while Desk lookups use the session access.
import { capabilities } from '../jose-task.mjs';
import { permissionsOf } from '../users.mjs';

// Leading filler is dropped first, so "hey jose, who am I" and "do you know who I am" match the same phrases.
const LEAD = /^(?:(?:hey|hi|ok|okay|so|and|please|jose|can you tell me|do you know|tell me)\b[\s,]*)/;
const KINDS = [
  ['who', /^(?:who am i|who i am|who am i signed in as|what(?:'?s| is) my name|who are you talking to)$/],
  ['role', /^(?:what(?:'?s| is) my (?:role|position)|am i an? admin)$/],
  ['access', /^(?:what can i access|what do i have access to|what are my permissions|what am i allowed to do)$/],
];

export function identityRequest(text) {
  let s = String(text || '').toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').trim();
  for (let prev = null; prev !== s;) { prev = s; s = s.replace(LEAD, '').trim(); }
  return KINDS.find(([, re]) => re.test(s))?.[0] || null;
}

const NO_PERSON = 'This sign-in is not linked to a person, so I cannot say who you are. Open Call Jose from your own HighLevel or Slack link.';
const NO_NAME = "You're signed in, but the user list has no name for you. An admin can add it in Admin, People.";

export function identityAnswer(kind, { person = null, who = null, access = null, env = {} } = {}) {
  if (!person) return NO_PERSON;
  const admin = (person.roles || []).includes('admin');
  // The directory says admin, but this sign-in may carry less (a limited key). Say both.
  const roleWords = !admin ? 'on the A2Z team' : access?.admin ? 'an A2Z admin' : 'an A2Z admin, but this sign-in does not have admin rights';
  // The Desk needs a known person behind the call (users.mjs), so rights without one are not claimed.
  const may = permissionsOf(who || {}, access || {});
  const rawName = String(person.name || '').trim();
  // A name that is only an id is not a name; never speak the id.
  const named = rawName && rawName !== String(person.ghlUserId || '') && rawName !== String(person.slackUserId || '');
  const name = named ? rawName : '';
  const deskAccess = { ...(who?.deskAccess || access), admin: may.deskWrite };

  if (!name && kind !== 'access') return NO_NAME;
  if (kind === 'who') return `You're ${name}, ${roleWords}.`;

  if (kind === 'role') {
    const canWrite = may.deskWrite && capabilities(env, deskAccess).can.deskWrite;
    return `You're ${name}, ${roleWords}.` + (canWrite ? ' You can change Estimating Desk jobs.' : '');
  }

  if (kind === 'access') {
    const narrow = capabilities(env, deskAccess, { readMail: true });
    const broad = capabilities(env, access || {}, { readMail: true });
    // Lookups may be allowed when writes are not: say so instead of listing a write the sign-in lacks.
    const extra = may.deskRead && broad.can.deskRead && !narrow.can.deskRead ? 'You can look up Estimating Desk jobs but not change them. ' : '';
    const list = narrow.list;
    const join = list.length < 3 ? list.join(' and ') : list.slice(0, -1).join(', ') + ', and ' + list.at(-1);
    const first = list.length ? 'Right now I can ' + join + '. ' : (extra ? '' : 'Nothing is enabled for this sign-in. ');
    return first + extra + "I never send email or messages myself, and I can't read Slack.";
  }

  return null;
}
