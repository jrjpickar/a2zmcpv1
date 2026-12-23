// The access block of whoami: is mail, the brain and conversations on for this caller, and if not, why.
// So a client can say "ask an admin to turn on Mailbox for you" in place of a bare permission error.
// It names switches and scopes only. Never a setting's name or value, a key, or another person.
import { isPersonCaller } from './caller-mailbox.mjs';
import { brainGranted } from './donut-mcp.mjs';

const REASONS = {
  mailbox_off: 'Mailbox is off for you. Ask an admin to turn on "Their mailbox" for you in People. Your key stays the same.',
  no_scope: 'This key does not include it. Ask an admin for a key with that access.',
  no_comms_role: 'Your key does not have the comms role. Ask an admin for a key that includes it.',
  not_linked: 'Your sign-in is not linked to a HighLevel user. Ask an admin to link it in People.',
  no_email: 'Your HighLevel user has no email address, so your mailbox cannot be found.',
  lookup_denied: 'HighLevel refused to look up your email. An admin needs to add the scope users.readonly to the HighLevel private integration.',
  lookup_failed: 'Your mailbox address could not be looked up right now. Try again shortly.',
  not_set_up: 'This is not set up on the server.',
  brain_off: 'The Brain is off for you. Ask an admin to turn on "Brain snapshot" for you in People.',
};
const off = code => ({ on: false, code, reason: REASONS[code] });

export function accessReport({ user, person, caller, owner, scopes, env }, { accounts, ready }) {
  const has = scope => scopes.includes('*') || scopes.includes(scope);
  const named = isPersonCaller({ user, person, caller });

  const mail = () => {
    if (!has('mail:read')) return { ...off(user?.keyId && !user.mailbox ? 'mailbox_off' : 'no_scope'), drafts: false };
    const drafts = has('mail:draft') && (ready('email_create_draft') || ready('a2z_mail_create_draft'));
    if (!ready('a2z_mail_list') && !ready('email_search')) return { ...off('not_set_up'), drafts: false };
    if (named) { // a person opens only their own mailbox, so the address must be known
      if (!user?.ghlUserId) return { ...off('not_linked'), drafts: false };
      const { address, lookup } = accounts?.email || {};
      if (!address) return { ...off({ ok: 'no_email', not_found: 'no_email', denied: 'lookup_denied', not_configured: 'not_set_up' }[lookup] || 'lookup_failed'), drafts: false };
    }
    return { on: true, code: null, reason: null, drafts };
  };
  const brain = owner === true || brainGranted(env, { user, person, caller });
  return {
    mail: mail(),
    brain: brain ? { on: true, code: null, reason: null } : off(user?.keyId ? 'brain_off' : 'no_scope'),
    // on = this key may ask. HighLevel can still refuse; the ops_conversations error then names the scope to add.
    conversations: !has('ops:conv:read') ? off(user?.keyId ? 'no_comms_role' : 'no_scope') : ready('ops_conversations') ? { on: true, code: null, reason: null } : off('not_set_up'),
  };
}
