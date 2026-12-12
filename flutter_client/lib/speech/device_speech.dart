import 'speech.dart';

/// On-device speech (sherpa_onnx: Kokoro TTS, streaming STT, Silero VAD).
///
/// NOT IMPLEMENTED YET. The sherpa_onnx bindings could not be built or run in the session that wrote this file
/// (no Flutter SDK, no device), so no engine calls are written from memory. Everything around it (protocol, call state,
/// sentence queue, sign-in, model integrity) is implemented and tested against the [SpeechToText] and [TextToSpeech]
/// interfaces. Replace the bodies below, run on a real iPhone, Android phone and Mac, then record latency and voice
/// parity in docs/MULTI-USER-ROLLOUT.md. Until then the app reports that device speech is unavailable and shows text.
class DeviceSpeech implements SpeechToText, TextToSpeech {
  static const _message = 'Device speech is not installed on this build. Replies show as text.';

  @override
  Future<String?> listenOnce() => Future.error(const SpeechUnavailableException(_message));

  @override
  Future<void> speak(String sentence) => Future.error(const SpeechUnavailableException(_message));

  @override
  Future<void> stop() async {}
}
