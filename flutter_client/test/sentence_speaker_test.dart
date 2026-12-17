import 'package:a2z_jose/speech/sentence_speaker.dart';
import 'package:flutter_test/flutter_test.dart';
import 'fakes.dart';

void main() {
  test('speaks sentences in order and goes idle', () async {
    final tts = FakeTts();
    final speaker = SentenceSpeaker(tts);
    speaker..add('One.')..add('  ')..add('Two.');
    await speaker.idle;
    expect(tts.spoken, ['One.', 'Two.']);
    expect(speaker.speaking, isFalse);
  });

  test('stop drops everything still queued', () async {
    final tts = FakeTts();
    final speaker = SentenceSpeaker(tts);
    speaker..add('One.')..add('Two.')..add('Three.');
    await speaker.stop();
    await Future<void>.delayed(Duration.zero);
    expect(tts.spoken.length, lessThan(3));
    expect(tts.stops, 1);
  });
}
