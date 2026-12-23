// Twilio asks here what to do once the staff member answers a call started by ops_call_start. Public, but only a request signed by Twilio
// with the A2Z account's auth token is read. First answer: ask for 1. After 1: call the contact, once. It never records.
import { callKey, fromTwilio, publicUrl } from './lib/ops-call.mjs';
import { sendEnabled } from './lib/ops-send.mjs';
import { openJarvisStore } from './lib/jarvis-store.mjs';

const xml = body => new Response('<?xml version="1.0" encoding="UTF-8"?><Response>' + body + '</Response>', { headers: { 'content-type': 'text/xml; charset=utf-8', 'cache-control': 'no-store' } });
const say = text => '<Say>' + text + '</Say>';

export default async (request, { env = process.env, openStore = () => openJarvisStore(env), now = Date.now() } = {}) => {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const refuse = () => new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } });
  const token = new URL(request.url).searchParams.get('c') || '', site = publicUrl(env);
  if (!site || !/^[\w-]{43}$/.test(token) || Number(request.headers.get('content-length')) > 20000) return refuse();
  const body = await request.text();
  if (body.length > 20000) return refuse();
  const form = new URLSearchParams(body), address = site + '/api/calls/bridge?c=' + token;
  if (!fromTwilio(env, address, form, request.headers.get('x-twilio-signature'))) return refuse();
  const ended = () => xml(say('This call is no longer open. Goodbye.') + '<Hangup/>');
  if (!sendEnabled(env)) return ended();
  try {
    const store = await openStore(), held = await store.getWithMetadata(callKey(token)), call = held?.data;
    if (call?.state !== 'started' || !(call.until > now)) return ended();
    if (form.get('Digits') !== '1') {
      // No key, a voicemail or another key: nobody else is called.
      if (form.has('Digits')) return xml(say('The call was cancelled. Goodbye.') + '<Hangup/>');
      return xml('<Gather input="dtmf" numDigits="1" timeout="10" method="POST" action="' + address + '">' + say('A 2 Z call to the number ending in ' + call.to.slice(-4).split('').join(' ') + '. Press 1 to connect.') + '</Gather>' + say('No key was pressed. Goodbye.') + '<Hangup/>');
    }
    if (!(await store.setJSON(callKey(token), { ...call, state: 'connected' }, { onlyIfMatch: held.etag }))?.modified) return ended();
    return xml('<Dial callerId="' + call.from + '" timeout="30" answerOnBridge="true"><Number>' + call.to + '</Number></Dial>');
  } catch { return xml(say('The call could not be connected. Please try again.') + '<Hangup/>'); }
};
export const config = { path: '/api/calls/bridge', rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'] } };
