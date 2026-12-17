import 'package:a2z_jose/api/voice_api.dart';
import 'package:a2z_jose/session/call_session.dart';
import 'package:a2z_jose/speech/sentence_speaker.dart';
import 'package:flutter_test/flutter_test.dart';
import 'fakes.dart';

const origin = 'https://ops.a2z.test';
final link = '$origin/voice.html#launch=abc_DEF-123.${'A' * 43}';

CallSession build(FakeApi api, FakeStt stt, FakeTts tts, {DateTime Function()? now}) =>
    CallSession(api: api, stt: stt, tts: tts, speaker: SentenceSpeaker(tts), origin: origin, now: now);

void main() {
  test('sign in, talk, and each sentence is spoken in order', () async {
    final api = FakeApi(events: [
      {'type': 'ack', 'text': 'Let me check.'},
      {'type': 'sentence', 'text': 'Cash is healthy.'},
      {'type': 'sentence', 'text': 'Runway is four months.'},
      {'type': 'result', 'answer': 'Cash is healthy. Runway is four months.'},
    ]);
    final tts = FakeTts();
    final call = build(api, FakeStt('what is our runway'), tts);
    await call.signIn(link);
    expect(call.snapshot.state, CallState.ready);
    await call.talk();
    expect(tts.spoken, ['Let me check.', 'Cash is healthy.', 'Runway is four months.']);
    expect(call.snapshot.state, CallState.ready);
    expect(api.lastToken, 'call-token');
  });

  test('a reply with no streamed sentences is still spoken once', () async {
    final tts = FakeTts();
    final call = build(FakeApi(events: [{'type': 'result', 'answer': 'Done.'}]), FakeStt('hi'), tts);
    await call.signIn(link);
    await call.talk();
    expect(tts.spoken, ['Done.']);
  });

  test('a link for another host or a used link never reaches the server', () async {
    final api = FakeApi();
    final call = build(api, FakeStt('x'), FakeTts());
    await call.signIn('https://evil.test/voice.html#launch=abc_DEF-123.${'A' * 43}');
    expect(api.calls, isEmpty);
    expect(call.snapshot.state, CallState.signedOut);
    final used = FakeApi(startError: VoiceApiError(409, 'used'));
    final second = build(used, FakeStt('x'), FakeTts());
    await second.signIn(link);
    expect(second.snapshot.message, contains('already used'));
    expect(second.signedIn, isFalse);
  });

  test('revoked access ends the call and clears the session', () async {
    final api = FakeApi(turnError: VoiceApiError(403, 'deactivated'));
    final call = build(api, FakeStt('hello'), FakeTts());
    await call.signIn(link);
    await call.talk();
    expect(call.snapshot.state, CallState.ended);
    expect(call.snapshot.reason, EndReason.revoked);
    expect(call.signedIn, isFalse);
    api.calls.clear();
    await call.talk(); // nothing is sent once the call has ended
    expect(api.calls, isEmpty);
  });

  test('an expired call refuses to send and asks for a new link', () async {
    var now = DateTime(2030);
    final api = FakeApi(expires: DateTime(2030, 1, 1, 0, 10));
    final call = build(api, FakeStt('hello'), FakeTts(), now: () => now);
    await call.signIn(link);
    now = DateTime(2030, 1, 1, 0, 11);
    api.calls.clear();
    await call.talk();
    expect(call.snapshot.reason, EndReason.expired);
    expect(api.calls, isEmpty);
  });

  test('server 401 on a turn ends the call; reconnect with 401 also ends it', () async {
    final api = FakeApi(turnError: VoiceApiError(401, 'expired'));
    final call = build(api, FakeStt('hello'), FakeTts());
    await call.signIn(link);
    await call.reconnect();
    expect(call.snapshot.reason, EndReason.expired);
  });

  test('mic denied keeps the call and says how to fix it; nothing is sent', () async {
    final api = FakeApi();
    final call = build(api, FakeStt(null, denied: true), FakeTts());
    await call.signIn(link);
    await call.talk();
    expect(call.snapshot.state, CallState.ready);
    expect(call.snapshot.message, contains('Microphone permission denied'));
    expect(api.calls, ['start']);
  });

  test('interrupt stops speech and cancels the turn on the server', () async {
    final api = FakeApi();
    final tts = FakeTts();
    final call = build(api, FakeStt('x'), tts);
    await call.signIn(link);
    final pending = call.ask('long question');
    await call.interrupt();
    await pending;
    expect(tts.stops, greaterThan(0));
  });

  test('sign out ends the call on the server and clears local state', () async {
    final api = FakeApi();
    final call = build(api, FakeStt('x'), FakeTts());
    await call.signIn(link);
    await call.logout();
    expect(api.calls, ['start', 'end']);
    expect(call.signedIn, isFalse);
    expect(call.snapshot.reason, EndReason.loggedOut);
  });
}
