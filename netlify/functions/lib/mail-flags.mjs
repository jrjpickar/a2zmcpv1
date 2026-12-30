import { assertMailbox, callerMailbox, isPersonCaller } from './caller-mailbox.mjs';
import { commandCenterUrl, mailFeed } from './mail-feed.mjs';
import { ExposedError } from './http.mjs';

// This endpoint requires a separate Inbox write credential and mailbox enforcement.
export const mailFlagsReady = env => Boolean(env.MCP_MAIL_FLAGS_TOKEN?.trim() && env.MCP_MAIL_TOKEN?.trim());

function readState(message, id) {
  if (!message || message.id !== id) return null;
  if (typeof message.unread === 'boolean') return !message.unread;
  if (Array.isArray(message.flags) && message.flags.every(flag => typeof flag === 'string')) {
    return message.flags.some(flag => /^\\?seen$/i.test(flag));
  }
  return null;
}

export async function setMailRead({ id, read }, ctx) {
  if (typeof id !== 'string' || !/^([^\x00-\x1f\x7f]+):([0-9]{1,20}):([1-9][0-9]{0,9})$/.test(id) ||
      Number(id.split(':').at(-1)) > 4294967295 || typeof read !== 'boolean') {
    throw new ExposedError('Provide a valid message ID and read state.');
  }
  if (!isPersonCaller(ctx)) throw new ExposedError('Sign in as a person to change your own mailbox.');
  const mailbox = await callerMailbox(ctx);
  if (!mailbox) throw new ExposedError('Your mailbox could not be confirmed.');
  const token = ctx.env.MCP_MAIL_FLAGS_TOKEN?.trim();
  const readToken = ctx.env.MCP_MAIL_TOKEN?.trim();
  if (!token || !readToken) throw new ExposedError('Mailbox flag changes are not configured.');

  const fetchImpl = ctx.fetchImpl ?? fetch;
  const personId = ctx.user?.ghlUserId;
  if (typeof personId !== 'string' || !/^[\w-]{1,100}$/.test(personId)) {
    throw new ExposedError('Your sign-in cannot authorize mailbox changes.');
  }
  const inspect = async () => readState(await mailFeed('message', {
    token: readToken, fetchImpl, mailbox, query: { id },
  }), id);
  // The write service must explicitly confirm this person, mailbox and scoped capability.
  // It must repeat that authorization on every POST.
  const writeHeaders = { Authorization: 'Bearer ' + token, Accept: 'application/json',
    'X-A2Z-Mailbox': mailbox, 'X-A2Z-Person-ID': personId };
  try {
    const capability = await fetchImpl(new URL('/api/mcp/mail/flags/capabilities', commandCenterUrl), {
      headers: writeHeaders, redirect: 'error', signal: AbortSignal.timeout(9000),
    });
    if (!capability.ok) throw new Error();
    assertMailbox(mailbox, capability.headers.get('x-a2z-mailbox'));
    const grant = await capability.json();
    if (grant.personId !== personId || !Array.isArray(grant.capabilities) || !grant.capabilities.includes('mail:set-read')) throw new Error();
  } catch {
    throw new ExposedError('The mailbox service did not authorize flag changes for your sign-in.');
  }
  // Confirm the mailbox and message before making any change.
  const before = await inspect();
  if (before === null) throw new ExposedError('The mailbox did not confirm the message state. Refresh and try again.');
  if (before === read) return { id, read: before };

  let uncertain = false;
  let response;
  try {
    response = await fetchImpl(new URL('/api/mcp/mail/flags', commandCenterUrl), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(9000),
      headers: { ...writeHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, read }),
    });
    if (response.ok) {
      try { assertMailbox(mailbox, response.headers.get('x-a2z-mailbox')); }
      catch { throw new ExposedError('The change may have happened. Refresh the mailbox before retrying.'); }
    }
    else if (response.status >= 500) uncertain = true;
    else throw new ExposedError('The mailbox refused the flag change. Refresh before retrying.');
  } catch (error) {
    if (error instanceof ExposedError) throw error;
    uncertain = true;
  }
  // A lost reply can follow a successful write. Never repeat the write automatically.
  try {
    const after = await inspect();
    if (after === read) return { id, read: after };
  } catch { /* The change may have happened even if readback failed. */ }
  throw new ExposedError(uncertain
    ? 'The change may have happened. Refresh the mailbox before retrying.'
    : 'The mailbox did not confirm the requested state. Refresh before retrying.');
}
