import 'dart:async';
import 'dart:math';
import '../api/voice_api.dart';
import '../speech/sentence_speaker.dart';
import '../speech/speech.dart';
import 'launch_link.dart';

enum CallState { signedOut, connecting, ready, listening, thinking, speaking, ended }

enum EndReason { none, expired, revoked, loggedOut, offline }

class CallSnapshot {
  const CallSnapshot(this.state, {this.message = '', this.transcript = '', this.answer = '', this.reason = EndReason.none});
  final CallState state;
  final String message;
  final String transcript;
  final String answer;
  final EndReason reason;
}

/// One person's call. Holds no business data beyond the last few turns, and nothing is written to disk.
/// Push to talk is the default and the only mode: iOS and browsers do not allow a background microphone or wake word.
class CallSession {
  CallSession({
    required this.api,
    required this.stt,
    required this.speaker,
    required this.tts,
    required this.origin,
    DateTime Function()? now,
    String Function()? newId,
  })  : _now = now ?? DateTime.now,
        _newId = newId ?? _uuid;

  final VoiceApi api;
  final SpeechToText stt;
  final SentenceSpeaker speaker;
  final TextToSpeech tts;
  final String origin;
  final DateTime Function() _now;
  final String Function() _newId;
  final _changes = StreamController<CallSnapshot>.broadcast();
  final List<Map<String, String>> _history = [];
  VoiceSession? _session;
  String? _activeTurn;
  CallSnapshot _snapshot = const CallSnapshot(CallState.signedOut);

  Stream<CallSnapshot> get changes => _changes.stream;
  CallSnapshot get snapshot => _snapshot;
  bool get signedIn => _session != null;

  void _set(CallSnapshot next) {
    _snapshot = next;
    if (!_changes.isClosed) _changes.add(next);
  }

  bool get _expired => _session == null || !_now().isBefore(_session!.expires);

  /// Redeems the single-use link. Each link signs in exactly one person, as that person.
  Future<void> signIn(String link) async {
    final token = launchTokenFrom(link, configuredOrigin: origin);
    if (token == null) {
      _set(const CallSnapshot(CallState.signedOut, message: 'That is not a valid A2Z call link. Run /call-a2z in Slack for a new one.'));
      return;
    }
    _set(const CallSnapshot(CallState.connecting, message: 'Connecting…'));
    try {
      _session = await api.start(token);
      _history.clear();
      _set(const CallSnapshot(CallState.ready, message: 'Hold the button and talk.'));
    } on VoiceApiError catch (error) {
      _session = null;
      _set(CallSnapshot(CallState.signedOut, message: error.status == 409 ? 'This link was already used. Run /call-a2z again.' : error.message));
    } catch (_) {
      _session = null;
      _set(const CallSnapshot(CallState.signedOut, message: 'Network error. Check your connection and try again.'));
    }
  }

  /// Re-checks the call after a lost connection or a phone wake. Never revives an ended call.
  Future<void> reconnect() async {
    final session = _session;
    if (session == null || _expired) return _end(EndReason.expired);
    try {
      await api.resume(session.token);
      _set(const CallSnapshot(CallState.ready, message: 'Reconnected.'));
    } on VoiceApiError catch (error) {
      await _end(error.revoked ? EndReason.revoked : EndReason.expired);
    } catch (_) {
      _set(const CallSnapshot(CallState.ready, message: 'Still offline. Try again when your connection returns.', reason: EndReason.offline));
    }
  }

  /// Push to talk: listen, send the text, speak each sentence as it arrives.
  Future<void> talk() async {
    final session = _session;
    if (session == null || _expired) return _end(EndReason.expired);
    if (_snapshot.state == CallState.speaking || _snapshot.state == CallState.thinking) await interrupt();
    _set(const CallSnapshot(CallState.listening, message: 'Listening…'));
    String? heard;
    try {
      heard = await stt.listenOnce();
    } on MicDeniedException {
      _set(const CallSnapshot(CallState.ready, message: 'Microphone permission denied. Allow it in Settings, or type instead.'));
      return;
    } on SpeechUnavailableException catch (error) {
      _set(CallSnapshot(CallState.ready, message: error.message));
      return;
    }
    if (heard == null || heard.trim().isEmpty) {
      _set(const CallSnapshot(CallState.ready, message: 'I did not catch that.'));
      return;
    }
    await ask(heard.trim());
  }

  Future<void> ask(String text) async {
    final session = _session;
    if (session == null || _expired) return _end(EndReason.expired);
    final id = _newId();
    _activeTurn = id;
    _set(CallSnapshot(CallState.thinking, message: 'Thinking…', transcript: text));
    var spoke = false;
    var answer = '';
    try {
      await for (final event in api.turn(session.token, id, text, List.of(_history))) {
        if (_activeTurn != id) return; // interrupted: ignore the rest
        switch (event['type']) {
          case 'ack':
          case 'sentence':
            final sentence = (event['text'] as String?) ?? '';
            if (sentence.isNotEmpty) {
              spoke = spoke || event['type'] == 'sentence';
              _set(CallSnapshot(CallState.speaking, message: '', transcript: text, answer: answer));
              speaker.add(sentence);
            }
          case 'result':
            answer = (event['answer'] as String?) ?? '';
            if (!spoke && answer.isNotEmpty) speaker.add(answer); // a reply with no streamed sentences
        }
      }
      if (_activeTurn != id) return;
      _history
        ..add({'role': 'user', 'content': text})
        ..add({'role': 'assistant', 'content': answer});
      while (_history.length > 6) { _history.removeAt(0); }
      _set(CallSnapshot(CallState.speaking, transcript: text, answer: answer));
      await speaker.idle;
      if (_activeTurn == id) _set(CallSnapshot(CallState.ready, transcript: text, answer: answer, message: 'Hold the button and talk.'));
    } on VoiceApiError catch (error) {
      await speaker.stop();
      if (error.status == 409) return; // interrupted on purpose
      if (error.expired || error.revoked) return _end(error.revoked ? EndReason.revoked : EndReason.expired);
      _set(CallSnapshot(CallState.ready, transcript: text, message: error.message));
    } catch (_) {
      await speaker.stop();
      _set(CallSnapshot(CallState.ready, transcript: text, message: 'Network error. Reconnect to continue.', reason: EndReason.offline));
    }
  }

  /// Talk over Jose: stop speaking now and tell the server to drop the turn.
  Future<void> interrupt() async {
    final id = _activeTurn;
    _activeTurn = null;
    await stt.stop();
    await speaker.stop();
    final session = _session;
    if (id != null && session != null) unawaited(api.cancel(session.token, id));
    if (_session != null) _set(const CallSnapshot(CallState.ready, message: 'Hold the button and talk.'));
  }

  Future<void> logout() async {
    final session = _session;
    _activeTurn = null;
    await speaker.stop();
    await stt.stop();
    _session = null;
    _history.clear();
    if (session != null) await api.end(session.token);
    _set(const CallSnapshot(CallState.signedOut, message: 'Signed out.', reason: EndReason.loggedOut));
  }

  Future<void> _end(EndReason reason) async {
    _activeTurn = null;
    await speaker.stop();
    await stt.stop();
    _session = null;
    _history.clear();
    _set(CallSnapshot(
      CallState.ended,
      reason: reason,
      message: reason == EndReason.revoked
          ? 'Your A2Z access was turned off. Ask an admin.'
          : 'Your call ended. Run /call-a2z in Slack for a new link.',
    ));
  }

  Future<void> dispose() async {
    await _changes.close();
  }
}

String _uuid() {
  final random = Random.secure();
  String hex(int length) => List.generate(length, (_) => random.nextInt(16).toRadixString(16)).join();
  return '${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[random.nextInt(4)]}${hex(3)}-${hex(12)}';
}
