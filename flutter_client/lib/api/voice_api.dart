import 'dart:async';
import 'dart:convert';
import 'package:http/http.dart' as http;
import 'ndjson.dart';

/// Failure from the server. [status] 401 means the call ended or expired and the person must open a new /call-a2z link.
class VoiceApiError implements Exception {
  VoiceApiError(this.status, this.message);
  final int status;
  final String message;
  bool get expired => status == 401;
  bool get revoked => status == 403;
  @override
  String toString() => 'VoiceApiError($status): $message';
}

class VoiceSession {
  VoiceSession(this.token, this.expires);
  final String token;
  final DateTime expires;
}

abstract class VoiceApi {
  Future<VoiceSession> start(String launch);
  Future<DateTime> resume(String token);
  Stream<Map<String, dynamic>> turn(String token, String id, String text, List<Map<String, String>> history);
  Future<void> cancel(String token, String id);
  Future<void> end(String token);
}

/// Talks to the existing A2Z voice endpoints. The app sends only text. Speech is made and heard on the device.
/// Identity is the single-use Slack launch link, then the per-call token. There is no shared key in this app.
class HttpVoiceApi implements VoiceApi {
  HttpVoiceApi({required this.origin, http.Client? client}) : _client = client ?? http.Client();
  final String origin; // https://… the published A2Z origin (VOICE_ORIGIN)
  final http.Client _client;

  Map<String, String> _headers([String? token]) => {
        'Origin': origin,
        'Content-Type': 'application/json',
        if (token != null) 'x-a2z-voice': token,
      };

  Future<Map<String, dynamic>> _post(String path, Map<String, dynamic> body, [String? token]) async {
    final response = await _client
        .post(Uri.parse('$origin$path'), headers: _headers(token), body: jsonEncode(body))
        .timeout(const Duration(seconds: 20));
    final value = response.body.isEmpty ? <String, dynamic>{} : jsonDecode(response.body) as Map<String, dynamic>;
    if (response.statusCode != 200) {
      throw VoiceApiError(response.statusCode, (value['error'] as String?) ?? 'Call Jose unavailable.');
    }
    return value;
  }

  @override
  Future<VoiceSession> start(String launch) async {
    final value = await _post('/api/voice', {'action': 'start', 'launch': launch});
    return VoiceSession(value['token'] as String, DateTime.fromMillisecondsSinceEpoch(value['expires'] as int));
  }

  @override
  Future<DateTime> resume(String token) async {
    final value = await _post('/api/voice', {'action': 'resume'}, token);
    return DateTime.fromMillisecondsSinceEpoch(value['expires'] as int);
  }

  @override
  Stream<Map<String, dynamic>> turn(String token, String id, String text, List<Map<String, String>> history) async* {
    final request = http.Request('POST', Uri.parse('$origin/api/ask'))
      ..headers.addAll(_headers(token))
      ..body = jsonEncode({
        'action': 'turn', 'id': id, 'text': text, 'history': history,
        'stream': true, 'clientSpeech': true, 'speak': false,
      });
    final response = await _client.send(request).timeout(const Duration(seconds: 30));
    if (response.statusCode != 200) {
      final body = await response.stream.bytesToString();
      String message = 'Call Jose unavailable.';
      try { message = (jsonDecode(body) as Map<String, dynamic>)['error'] as String? ?? message; } catch (_) {}
      throw VoiceApiError(response.statusCode, message);
    }
    await for (final event in ndjsonEvents(response.stream)) {
      if (event['type'] == 'error') {
        throw VoiceApiError((event['status'] as int?) ?? 503, (event['error'] as String?) ?? 'Call Jose unavailable.');
      }
      yield event;
    }
  }

  @override
  Future<void> cancel(String token, String id) async {
    try { await _post('/api/voice', {'action': 'cancel', 'id': id}, token); } on VoiceApiError { /* already over */ }
  }

  @override
  Future<void> end(String token) async {
    try { await _post('/api/voice', {'action': 'end'}, token); } on VoiceApiError { /* already over */ }
  }
}
