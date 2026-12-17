/// What the call needs from the device. The real engine (sherpa_onnx) and test fakes both implement these.
abstract class SpeechToText {
  /// Listens until the person stops talking or [stop] is called. Returns the text, or null if nothing was heard.
  /// Throws [MicDeniedException] when the microphone permission is missing.
  Future<String?> listenOnce();
  Future<void> stop();
}

abstract class TextToSpeech {
  /// Speaks one sentence and completes when playback ends. Completes early if [stop] is called.
  Future<void> speak(String sentence);
  Future<void> stop();
}

class MicDeniedException implements Exception {
  const MicDeniedException();
  @override
  String toString() => 'Microphone permission denied.';
}

class SpeechUnavailableException implements Exception {
  const SpeechUnavailableException(this.message);
  final String message;
  @override
  String toString() => message;
}
