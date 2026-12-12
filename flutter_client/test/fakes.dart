import 'dart:async';
import 'package:a2z_jose/api/voice_api.dart';
import 'package:a2z_jose/speech/speech.dart';

class FakeTts implements TextToSpeech {
  final spoken = <String>[];
  int stops = 0;
  @override
  Future<void> speak(String sentence) async => spoken.add(sentence);
  @override
  Future<void> stop() async => stops++;
}

class FakeStt implements SpeechToText {
  FakeStt(this.result, {this.denied = false});
  String? result;
  bool denied;
  @override
  Future<String?> listenOnce() async {
    if (denied) throw const MicDeniedException();
    return result;
  }
  @override
  Future<void> stop() async {}
}

class FakeApi implements VoiceApi {
  FakeApi({this.events = const [], this.startError, this.turnError, DateTime? expires})
      : expires = expires ?? DateTime(2100);
  List<Map<String, dynamic>> events;
  VoiceApiError? startError, turnError;
  DateTime expires;
  final calls = <String>[];
  String? lastToken;
  @override
  Future<VoiceSession> start(String launch) async {
    calls.add('start');
    if (startError != null) throw startError!;
    return VoiceSession('call-token', expires);
  }
  @override
  Future<DateTime> resume(String token) async {
    calls.add('resume');
    if (turnError != null) throw turnError!;
    return expires;
  }
  @override
  Stream<Map<String, dynamic>> turn(String token, String id, String text, List<Map<String, String>> history) async* {
    calls.add('turn');
    lastToken = token;
    if (turnError != null) throw turnError!;
    for (final event in events) { yield event; }
  }
  @override
  Future<void> cancel(String token, String id) async => calls.add('cancel');
  @override
  Future<void> end(String token) async => calls.add('end');
}
