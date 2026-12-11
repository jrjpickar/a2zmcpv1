import test from 'node:test';
import assert from 'node:assert/strict';
import { voiceAccess } from '../netlify/functions/voice.mjs';
import { createDirectory, resolveActor } from '../netlify/functions/lib/users.mjs';

const env = {
  GHL_APP_SHARED_SECRET: 'test-shared-key', GHL_SESSION_SECRET: 'test-session-secret-long-enough-12345',
  GHL_MARKETPLACE_COMPANY_ID: 'company', GHL_LOCATION_ID: 'location', GHL_MARKETPLACE_ALLOWED_USERS: 'ghl-user',
  VOICE_SLACK_LINKS: '{"T01:U01":"ghl-user"}', SLACK_ALLOWED_USERS: 'U01', A2Z_SLACK_ADMIN_USERS: 'U01',
};
const session = { userId: 'ghl-user', companyId: 'company', activeLocation: 'location', slackId: 'T01:U01' };

test('linked Slack voice sessions honor the existing Slack admin permission without granting mailbox access', () => {
  const access = voiceAccess(session, env, createDirectory());
  assert.equal(access.admin, true);
  assert.equal(access.mailbox, false);
  assert.equal(resolveActor(access, env, createDirectory()).deskAccess.admin, true);
});

test('voice admin is not granted to ordinary linked users, unlinked sessions, or marketplace-only sign-ins', () => {
  assert.equal(voiceAccess(session, { ...env, A2Z_SLACK_ADMIN_USERS: '' }, createDirectory()).admin, false);
  assert.equal(voiceAccess(session, { ...env, SLACK_ALLOWED_USERS: '' }, createDirectory()).admin, false);
  assert.equal(voiceAccess(session, { ...env, VOICE_SLACK_LINKS: '{}' }, createDirectory()).admin, false);
  assert.equal(voiceAccess({ ...session, slackId: undefined }, env, createDirectory()).admin, false);
});

test('the directory remains authoritative and its separate Desk-write permission is preserved', () => {
  const user = { uid: 'u_abcdefghij', name: 'Test operator', ghlUserId: 'ghl-user', slackUserId: 'U01', active: true, deskAdmin: false, roles: ['admin'] };
  const directory = createDirectory([user]);
  const access = voiceAccess(session, env, directory);
  assert.equal(access.admin, true);
  assert.equal(resolveActor(access, env, directory).deskAccess.admin, false);
  assert.equal(voiceAccess(session, env, createDirectory([{ ...user, roles: [] }])).admin, false);
  assert.equal(voiceAccess(session, env, createDirectory([{ ...user, active: false }])).admin, false);
});
