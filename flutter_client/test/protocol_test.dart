import 'dart:convert';
import 'package:a2z_jose/api/ndjson.dart';
import 'package:a2z_jose/session/launch_link.dart';
import 'package:a2z_jose/speech/model_store.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';

final token = 'abc_DEF-123.${'A' * 43}';
const origin = 'https://ops.a2z.test';

void main() {
  test('ndjson joins split chunks and drops junk lines', () async {
    final chunks = [utf8.encode('{"type":"sen'), utf8.encode('tence","text":"Hi."}\nnot json\n{"type":"result"}\n{"type":"par')];
    final events = await ndjsonEvents(Stream.fromIterable(chunks)).toList();
    expect(events.map((e) => e['type']), ['sentence', 'result']);
  });

  test('launch link: token only from the configured origin or the app scheme', () {
    expect(launchTokenFrom('$origin/voice.html#launch=$token', configuredOrigin: origin), token);
    expect(launchTokenFrom('a2zjose://launch?token=$token', configuredOrigin: origin), token);
    expect(launchTokenFrom('https://evil.test/voice.html#launch=$token', configuredOrigin: origin), isNull);
    expect(launchTokenFrom('http://ops.a2z.test/voice.html#launch=$token', configuredOrigin: origin), isNull);
    expect(launchTokenFrom('$origin/voice.html#launch=short', configuredOrigin: origin), isNull);
    expect(launchTokenFrom('not a url at all', configuredOrigin: origin), isNull);
  });

  test('model files are refused without a pinned hash or with a wrong one', () {
    final bytes = utf8.encode('model');
    final good = sha256.convert(bytes).toString();
    verifyModelBytes(ModelFile(name: 'm', url: 'u', sha256: good), bytes);
    expect(() => verifyModelBytes(const ModelFile(name: 'm', url: 'u', sha256: ''), bytes), throwsA(isA<ModelIntegrityException>()));
    expect(() => verifyModelBytes(ModelFile(name: 'm', url: 'u', sha256: good), utf8.encode('tampered')), throwsA(isA<ModelIntegrityException>()));
  });
}
