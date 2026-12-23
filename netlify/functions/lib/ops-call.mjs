// Phone calls from Donut, through the A2Z Twilio account. Two steps, so every call has its own yes:
//   ops_call_preview  checks everything and calls nobody. It answers who will be called, from which A2Z number, and on which phone the staff
//                     member is rung, with a confirmToken that works once, for this person only, for 2 minutes.
//   ops_call_start    takes only that token. Twilio rings the staff member first. The client is called only after the staff member presses 1,
//                     so a voicemail or a wrong pickup never reaches a client.
// Rules kept here, not left to the caller: off unless MCP_SEND=on; the staff phone comes from HighLevel (never from an argument); the client must be
// a HighLevel contact that did not opt out of calls; the From number must be in the Twilio account; per-person rate limit; nothing is recorded.
// Settings: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, GHL_PIT_TOKEN (contacts.readonly, users.readonly), URL (set by Netlify) or A2Z_PUBLIC_URL, optional A2Z_CALL_FROM.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ExposedError, readJson, required } from './http.mjs';
import { fail, fetchGhlUsers } from './ops-read.mjs';
import { hash, inQuietHours, sendEnabled, take, tenDigits } from './ops-send.mjs';

const GHL = 'https://services.leadconnectorhq.com', TWILIO = 'https://api.twilio.com/2010-04-01/Accounts/';
export const CALL_RATE = Object.freeze({ perMinute: 3, perHour: 30 });
export const CALL_TTL = 120000; // the yes, and the time to press 1, must be fresh
const TOKEN = /^[\w-]{43}$/, SID = /^AC[a-f0-9]{32}$/i;
// One record per person, replaced by their next preview, so old phone numbers do not pile up. It keeps only the hash of the token.
export const personId = id => hash(id).slice(0, 32);
export const callKey = id => 'ops-call/person/' + id;
export const bridgeUrl = (site, id, token) => site + '/api/calls/bridge?p=' + id + '&c=' + token;
// +1 is shared with Canada and the Caribbean, where a call can cost much more. Only US numbers, and no premium numbers.
const NOT_US = new Set(('900 976 242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876 ' +
  '204 226 236 249 250 257 263 289 306 343 354 365 367 368 382 387 403 416 418 428 431 437 438 450 460 468 474 506 514 519 548 579 581 584 587 600 604 613 622 639 647 672 683 705 709 742 753 778 780 782 807 819 825 867 873 879 902 905').split(' '));
const callable = digits => !NOT_US.has(digits.slice(0, 3));
// Stricter than for texts: a foreign number that only ends in the same 10 digits is another person.
function usPhone(contact) { try { return /^\s*\+(?!1)/.test(contact?.phone || '') ? '' : tenDigits(contact?.phone); } catch { return ''; } }
const hidden = digits => '***-***-' + digits.slice(-4);

// The registered public address. Never taken from the request, so a forged Host cannot send Twilio elsewhere.
export function publicUrl(env) {
  try { const url = new URL(env.A2Z_PUBLIC_URL?.trim() || env.URL?.trim() || ''); return url.protocol === 'https:' ? url.origin : null; } catch { return null; }
}
export const callsReady = env => sendEnabled(env) && SID.test(env.TWILIO_ACCOUNT_SID?.trim() || '') && Boolean(env.TWILIO_AUTH_TOKEN?.trim() && env.GHL_PIT_TOKEN?.trim() && publicUrl(env));

function twilio(env) {
  if (!callsReady(env)) throw new ExposedError('Calling is not set up on the A2Z server.');
  const sid = env.TWILIO_ACCOUNT_SID.trim();
  return { base: TWILIO + sid, headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + env.TWILIO_AUTH_TOKEN.trim()).toString('base64'), Accept: 'application/json' } };
}
function person(user) {
  if (!user?.id || !user.ghlUserId) throw new ExposedError('Calling needs a signed-in person linked to a HighLevel user. Shared keys cannot call.');
  return user;
}
const only = (args, keys) => { for (const key of Object.keys(args)) if (!keys.includes(key)) throw new RangeError('Unknown argument: ' + key); };

async function voiceLines(env, fetchImpl) {
  const { base, headers } = twilio(env);
  let data;
  try { data = await readJson(base + '/IncomingPhoneNumbers.json?PageSize=200', { headers, signal: AbortSignal.timeout(8000) }, { fetchImpl }); }
  catch (error) { throw fail('Twilio', error); }
  if (!Array.isArray(data?.incoming_phone_numbers)) throw new ExposedError('Twilio is unavailable: invalid response.');
  return data.incoming_phone_numbers.filter(row => row?.capabilities?.voice === true && /^\+1\d{10}$/.test(row.phone_number || ''))
    .map(row => ({ number: row.phone_number, name: String(row.friendly_name || '').slice(0, 60) || row.phone_number }));
}

export async function opsCallPreview(args, env, { fetchImpl = fetch, now = Date.now(), user, openStore } = {}) {
  only(args, ['to', 'from']);
  twilio(env);
  const who = person(user), to = tenDigits(args.to);
  if (!callable(to)) throw new RangeError('That number cannot be called from here');
  const wanted = args.from === undefined ? null : '+1' + tenDigits(args.from);
  const headers = { Authorization: 'Bearer ' + required(env, 'GHL_PIT_TOKEN'), Version: '2021-07-28', Accept: 'application/json' };
  const locationId = env.GHL_LOCATION_ID?.trim() || 'QUcu2PEAxPV1sQm1GQCq';
  const [lines, staff, found] = await Promise.all([
    voiceLines(env, fetchImpl),
    fetchGhlUsers(env, fetchImpl, AbortSignal.timeout(8000)).catch(error => { throw fail('HighLevel users', error, 'users.readonly'); }),
    readJson(GHL + '/contacts/?' + new URLSearchParams({ locationId, query: to, limit: '10' }), { headers, signal: AbortSignal.timeout(8000) }, { fetchImpl }).catch(error => { throw fail('HighLevel contacts', error, 'contacts.readonly'); }),
  ]);
  const matches = (Array.isArray(found?.contacts) ? found.contacts : []).filter(contact => contact?.id && usPhone(contact) === to);
  if (!matches.length) throw new ExposedError('No HighLevel contact has that number. Nobody was called.');
  if (matches.some(contact => contact.dnd === true || ['active', 'permanent'].includes(String(contact.dndSettings?.Call?.status || '').toLowerCase()))) throw new ExposedError('That contact opted out of calls (do not disturb). Nobody was called.');
  let own;
  try { own = tenDigits(staff.find(row => row.id === who.ghlUserId)?.phone || ''); } catch { throw new ExposedError('Your HighLevel profile has no US phone number. Add the phone you want to be rung on, then try again.'); }
  if (!callable(own)) throw new ExposedError('The phone in your HighLevel profile is not a US number. Nobody was called.');
  if (own === to) throw new ExposedError('That is your own phone number. Nobody was called.');
  if (!lines.length) throw new ExposedError('The A2Z Twilio account has no number that can call. Nobody was called.');
  const usual = env.A2Z_CALL_FROM?.trim(), line = wanted ? lines.find(row => row.number === wanted) : lines.find(row => row.number === usual) || (lines.length === 1 ? lines[0] : null);
  if (!line) return { ok: false, needsFrom: true, message: wanted ? 'That number is not in the A2Z Twilio account. Choose another number to call from.' : 'Choose the number to call from.', lines };
  if ('+1' + own === line.number) throw new ExposedError('Your phone in HighLevel is the A2Z number itself. Put your own phone in your HighLevel profile, then try again.');

  const token = randomBytes(32).toString('base64url'), names = [...new Set(matches.map(contact => String(contact.contactName || contact.name || [contact.firstName, contact.lastName].filter(Boolean).join(' ') || '').trim()).filter(Boolean))];
  try { await (await openStore()).setJSON(callKey(personId(who.id)), { state: 'previewed', token: hash(token), who: who.id, to: '+1' + to, from: line.number, own: '+1' + own, until: now + CALL_TTL }); }
  catch { throw new ExposedError('Calling is unavailable: state store error. Nobody was called.'); }
  return { ok: true, name: names.length === 1 ? names[0].slice(0, 120) : null, to: '+1' + to, from: line, yourPhone: hidden(own), expiresInSeconds: CALL_TTL / 1000,
    warnings: inQuietHours(env, now) ? ['It is outside normal calling hours (Pacific).'] : [], confirmToken: token,
    next: 'Show the person who will be called and wait for their yes. Then call ops_call_start with this confirmToken. Their phone rings first; the contact is called after they press 1.' };
}

export async function opsCallStart(args, env, { fetchImpl = fetch, now = Date.now(), user, openStore, note } = {}) {
  only(args, ['confirmToken']);
  const { base, headers } = twilio(env), who = person(user);
  const again = () => new ExposedError('This call was already started, or the yes is too old. Start again from the call button. Nobody was called now.');
  if (typeof args.confirmToken !== 'string' || !TOKEN.test(args.confirmToken)) throw new RangeError('confirmToken must come from ops_call_preview');
  const id = personId(who.id), key = callKey(id), token = hash(args.confirmToken);
  let store, call;
  try {
    store = await openStore();
    const held = await store.getWithMetadata(key), row = held?.data;
    if (!row || row.state !== 'previewed' || row.token !== token || row.who !== who.id || !(row.until > now)) throw again();
    const rate = 'ops-call/rate/' + id;
    if (!(await take(store, rate + '/m/' + Math.floor(now / 60000), CALL_RATE.perMinute)) || !(await take(store, rate + '/h/' + Math.floor(now / 3600000), CALL_RATE.perHour))) {
      throw new ExposedError('Rate limit: at most ' + CALL_RATE.perMinute + ' calls a minute and ' + CALL_RATE.perHour + ' an hour per person. Nobody was called.');
    }
    call = { ...row, state: 'started', until: now + CALL_TTL };
    if (!(await store.setJSON(key, call, { onlyIfMatch: held.etag }))?.modified) throw again(); // two presses: only one of them calls
  } catch (error) {
    if (error instanceof ExposedError) throw error;
    throw new ExposedError('Calling is unavailable: state store error. Nobody was called.');
  }
  note?.({ hash: hash('ops_call_start\u0000' + call.to + '\u0000' + token).slice(0, 8) });
  // From here the token is used up, whatever happens, so a retry can never place a second call.
  let response, data;
  try {
    response = await fetchImpl(base + '/Calls.json', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000), headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: call.own, From: call.from, Url: bridgeUrl(publicUrl(env), id, args.confirmToken), Method: 'POST', Timeout: '25' }) });
    data = await response.json().catch(() => ({}));
  } catch { throw new ExposedError('Twilio did not confirm the call, so your phone may or may not ring. Wait a moment before you try again.'); }
  if (!response.ok) {
    if (response.status >= 500 || response.status === 408) throw new ExposedError('Twilio did not confirm the call, so your phone may or may not ring. Wait a moment before you try again.');
    throw new ExposedError('Twilio refused the call (' + (Number.isInteger(data?.code) ? 'code ' + data.code : 'HTTP ' + response.status) + '). Nobody was called.');
  }
  return { ok: true, status: 'ringing_you', callId: /^CA[a-f0-9]{32}$/i.test(data?.sid || '') ? data.sid : null, yourPhone: hidden(call.own), to: hidden(call.to), next: 'Answer your phone and press 1. Then the contact is called.' };
}

// Twilio signs each request: HMAC-SHA1 of the full address and the sorted form fields, with the account's auth token.
export function fromTwilio(env, url, form, given) {
  const key = env.TWILIO_AUTH_TOKEN?.trim();
  if (!key || typeof given !== 'string') return false;
  const text = url + [...form.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, value]) => name + value).join('');
  const a = Buffer.from(createHmac('sha1', key).update(text).digest('base64')), b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}
