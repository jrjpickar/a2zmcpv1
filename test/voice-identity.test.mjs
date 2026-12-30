import test from 'node:test';
import assert from 'node:assert/strict';
import { identityRequest, identityAnswer } from '../netlify/functions/lib/voice/identity.mjs';
import { resolveActor, createDirectory, parseUsers } from '../netlify/functions/lib/users.mjs';
import { capabilities } from '../netlify/functions/lib/jose-task.mjs';

const DESK = { ESTIMATING_URL: 'https://desk.test', ESTIMATING_ACTION_KEY: 'test-desk-key' };
const EDGE = { EDGE_URL: 'https://edge.test', EDGE_KEY: 'test-edge-key' };
const ENVS = {
  desk: { ...DESK, ...EDGE },
  noDesk: { ...EDGE },
  none: {},
};

const users = parseUsers([
  { uid: 'u_dana234567', name: 'Dana Ruiz', ghlUserId: 'GHLDANA01', slackUserId: 'U0DANA0001', deskAdmin: true, roles: ['admin'] },
  { uid: 'u_leeabc2345', name: 'Lee Park', ghlUserId: 'GHLLEE0002', slackUserId: 'U0LEE00002', deskAdmin: false, roles: ['admin'] },
  { uid: 'u_samxyz2345', name: 'Sam Team', ghlUserId: 'GHLSAM0003', roles: [] },
  { uid: 'u_named22222', name: 'GHLNAME0004', ghlUserId: 'GHLNAME0004', roles: [] },
  { uid: 'u_slkid23456', name: 'U0SAME0005', slackUserId: 'U0SAME0005', roles: [] },
]);
const dir = createDirectory(users);
const byUid = uid => dir.userByUid(uid);

const SESSIONS = {
  dana: { userId: 'GHLDANA01', admin: true, mailbox: false },
  danaSlack: { slackUserId: 'U0DANA0001', admin: true, mailbox: false },
  lee: { userId: 'GHLLEE0002', admin: true, mailbox: false },
  sam: { userId: 'GHLSAM0003', admin: false, mailbox: false },
  stranger: { userId: 'GHLNOBODY9', admin: true, mailbox: false },
};

// Builds who with the real resolver and directory, then asks the module.
function run(kind, session, env) {
  const access = SESSIONS[session];
  const who = resolveActor(access, env, dir);
  const person = who.uid ? byUid(who.uid) : null;
  return { who, text: identityAnswer(kind, { person, who, access, env }) };
}

const KIND_OF = { who: 'who', role: 'role', access: 'access' };

test('every contract phrase maps to its kind', () => {
  const phrases = {
    who: ['who am I', 'what\'s my name', 'what is my name', 'do you know who I am', 'who am I signed in as', 'who are you talking to'],
    role: ['what is my role', 'what\'s my role', 'what is my position', 'am I an admin', 'what\'s my position'],
    access: ['what can I access', 'what do I have access to', 'what are my permissions', 'what am I allowed to do'],
  };
  for (const [kind, list] of Object.entries(phrases)) {
    for (const phrase of list) {
      assert.equal(identityRequest(phrase), KIND_OF[kind], phrase);
      assert.equal(identityRequest(phrase + '?'), KIND_OF[kind], phrase + '?');
      assert.equal(identityRequest(phrase.toUpperCase()), KIND_OF[kind], phrase.toUpperCase());
    }
  }
});

test('lead words are dropped before matching', () => {
  const leads = ['hey', 'hi', 'ok', 'okay', 'so', 'and', 'please', 'jose', 'can you tell me', 'do you know', 'tell me'];
  for (const lead of leads) {
    assert.equal(identityRequest(`${lead} who am I`), 'who', lead);
    assert.equal(identityRequest(`${lead}, what can I access.`), 'access', lead);
  }
  assert.equal(identityRequest('hey jose, can you tell me who am I?'), 'who');
  assert.equal(identityRequest('ok so am I an admin'), 'role');
});

test('speech-to-text style input matches', () => {
  assert.equal(identityRequest('hey jose who am i'), 'who');
  assert.equal(identityRequest('who am i'), 'who');
  assert.equal(identityRequest('what is my role'), 'role');
  assert.equal(identityRequest('what can i access'), 'access');
  assert.equal(identityRequest('what do i have access to'), 'access');
  assert.equal(identityRequest('jose what are my permissions'), 'access');
  assert.equal(identityRequest('whats my name'), 'who', 'speech to text drops the apostrophe');
});

test('near-miss phrases are not identity requests', () => {
  const misses = [
    'who am I meeting today', 'who am I supposed to call', 'who am I calling', 'who am I going to call',
    'what is my name on the Lacy job', 'what can you do', 'who is on the crew', 'who are you',
    'what can I do with the Lacy job', 'what am I allowed to do with the Lacy job',
    'what are my permissions for the Lacy job', 'what is my role on the Lacy job', 'am I an admin of the Lacy job',
    'what is my email', 'who do I have access to', 'who am I and what is the price',
    'tell me who the admins are', 'what\'s my position on the Lacy job', 'who am I?? and what is the price',
    'what can I access on the Lacy job', 'hey jose', '',
  ];
  assert.ok(misses.length >= 15);
  for (const phrase of misses) assert.equal(identityRequest(phrase), null, phrase);
});

test('admin with Desk write: who, role and access', () => {
  const who = run('who', 'dana', ENVS.desk);
  assert.equal(who.text, "You're Dana Ruiz, an A2Z admin.");

  const role = run('role', 'dana', ENVS.desk);
  assert.equal(role.text, "You're Dana Ruiz, an A2Z admin. You can change Estimating Desk jobs.");

  const access = run('access', 'dana', ENVS.desk);
  assert.match(access.text, /create a lead/);
  assert.match(access.text, /look up a job in the Estimating Desk/);
  assert.doesNotMatch(access.text, /not change them/);
  assert.match(access.text, /I never send email or messages myself, and I can't read Slack\.$/);
});

test('Slack sign-in gives the same answers for the same person', () => {
  const viaSlack = run('role', 'danaSlack', ENVS.desk);
  assert.equal(viaSlack.text, "You're Dana Ruiz, an A2Z admin. You can change Estimating Desk jobs.");
});

test('admin role without Desk write right: no write claims', () => {
  const role = run('role', 'lee', ENVS.desk);
  assert.equal(role.text, "You're Lee Park, an A2Z admin.");
  assert.doesNotMatch(role.text, /change/);

  const access = run('access', 'lee', ENVS.desk);
  assert.doesNotMatch(access.text, /create a lead|write a bid|change order/);
  assert.match(access.text, /You can look up Estimating Desk jobs but not change them\./);
  assert.match(access.text, /look up/);
});

test('plain team member: team role words and no write right', () => {
  assert.equal(run('who', 'sam', ENVS.desk).text, "You're Sam Team, on the A2Z team.");
  assert.equal(run('role', 'sam', ENVS.desk).text, "You're Sam Team, on the A2Z team.");
  // Desk lookups are admin-only, so Sam gets only the address search that the edge allows.
  const access = run('access', 'sam', ENVS.desk).text;
  assert.equal(access, 'Right now I can find a job by address. I never send email or messages myself, and I can\'t read Slack.');
  assert.equal(run('access', 'sam', ENVS.none).text, 'Nothing is enabled for this sign-in. I never send email or messages myself, and I can\'t read Slack.');
});

test('no linked person: every answer says so and names no one', () => {
  for (const kind of ['who', 'role', 'access']) {
    const { text } = run(kind, 'stranger', ENVS.desk);
    assert.match(text, /not linked to a person/);
    assert.match(text, /Call Jose from your own HighLevel or Slack/);
  }
  assert.match(identityAnswer('who', { person: null, env: {} }), /not linked to a person/);
});

test('name equal to a HighLevel or Slack id: no name spoken, id never spoken', () => {
  const ghlNamed = run('who', 'dana', ENVS.desk);
  assert.equal(ghlNamed.text, "You're Dana Ruiz, an A2Z admin.");

  const named = resolveActor({ userId: 'GHLNAME0004', admin: false }, ENVS.desk, dir);
  const person = byUid(named.uid);
  for (const kind of ['who', 'role', 'access']) {
    const text = identityAnswer(kind, { person, who: named, access: { admin: false }, env: ENVS.desk });
    assert.doesNotMatch(text, /GHLNAME0004/, kind);
    if (kind !== 'access') assert.match(text, /user list has no name for you/, kind);
  }

  const slackNamed = resolveActor({ slackUserId: 'U0SAME0005' }, ENVS.desk, dir);
  const slackText = identityAnswer('who', { person: byUid(slackNamed.uid), who: slackNamed, access: {}, env: ENVS.desk });
  assert.match(slackText, /user list has no name for you/);
  assert.doesNotMatch(slackText, /U0SAME0005/);
});

test('blank name is treated as no name', () => {
  const who = resolveActor(SESSIONS.sam, ENVS.desk, dir);
  const person = { ...byUid(who.uid), name: '   ' };
  assert.match(identityAnswer('who', { person, who, access: SESSIONS.sam, env: ENVS.desk }), /user list has no name for you/);
  // Contract: a nameless person is told they are signed in and that the list has no name, for role too.
  const role = identityAnswer('role', { person, who, access: SESSIONS.sam, env: ENVS.desk });
  assert.match(role, /signed in/);
  assert.match(role, /user list has no name for you/);
  assert.doesNotMatch(role, /signed in as on the A2Z team/);
});

test('env with no Desk configured: no write or Desk claims', () => {
  const role = run('role', 'dana', ENVS.noDesk);
  assert.equal(role.text, "You're Dana Ruiz, an A2Z admin.");

  const access = run('access', 'dana', ENVS.noDesk);
  assert.doesNotMatch(access.text, /Estimating Desk|create a lead/);

  const none = run('access', 'dana', ENVS.none);
  assert.equal(none.text, 'Nothing is enabled for this sign-in. I never send email or messages myself, and I can\'t read Slack.');
});

test('no answer holds a uid, HighLevel id or Slack id, and no claim exceeds capabilities()', () => {
  const sessions = Object.keys(SESSIONS);
  const envs = Object.values(ENVS);
  const secrets = users.flatMap(user => [user.uid, user.ghlUserId, user.slackUserId].filter(Boolean));
  for (const session of sessions) for (const env of envs) for (const kind of ['who', 'role', 'access']) {
    const { who, text } = run(kind, session, env);
    for (const secret of secrets) assert.ok(!text.includes(secret), `${kind}/${session} leaked ${secret}`);

    const deskAccess = who.deskAccess || SESSIONS[session];
    const { can } = capabilities(env, deskAccess, { readMail: true });
    if (/You can change Estimating Desk jobs\./.test(text)) assert.ok(can.deskWrite, `${kind}/${session} claims write`);
    if (/create a lead|write a bid|draft a change order|start the estimate|fill the cost sheet|generate the proposal|have the AI write/.test(text)) {
      assert.ok(can.deskWrite, `${kind}/${session} lists a write`);
    }
    if (/look up a job in the Estimating Desk/.test(text)) assert.ok(can.deskRead, `${kind}/${session} lists a Desk lookup`);
    if (/read your email/.test(text)) assert.ok(can.emailRead, `${kind}/${session} lists email`);
  }
});

test('a sign-in with less than its person is not told it has more', () => {
  const dana = byUid('u_dana234567');
  const limited = { userId: 'GHLDANA01', admin: false, mailbox: false };
  const who = resolveActor(limited, DESK, dir);
  const answer = kind => identityAnswer(kind, { person: dana, who, access: limited, env: ENVS.desk });
  assert.equal(answer('role'), "You're Dana Ruiz, an A2Z admin, but this sign-in does not have admin rights.");
  assert.doesNotMatch(answer('access'), /change order|create a lead/);
});

test('an admin with no HighLevel id is not promised Desk rights', () => {
  const only = createDirectory(parseUsers([{ uid: 'u_kimabc2345', name: 'Kim Slack', slackUserId: 'U0KIM00001', deskAdmin: true, roles: ['admin'] }]));
  const access = { slackUserId: 'U0KIM00001', admin: true, mailbox: false };
  const who = resolveActor(access, DESK, only);
  const answer = kind => identityAnswer(kind, { person: only.userByUid(who.uid), who, access, env: ENVS.desk });
  assert.equal(answer('role'), "You're Kim Slack, an A2Z admin.");
  assert.doesNotMatch(answer('access'), /Estimating Desk|change order|create a lead/);
});
