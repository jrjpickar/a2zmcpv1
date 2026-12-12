import 'dart:async';
import 'dart:collection';
import 'speech.dart';

/// Speaks model sentences in order as they arrive, so the first sentence plays while the rest is still being written.
/// [stop] drops everything queued and cuts the current sentence (barge-in, cancel, logout).
class SentenceSpeaker {
  SentenceSpeaker(this._tts);
  final TextToSpeech _tts;
  final Queue<String> _queue = Queue<String>();
  bool _running = false;
  int _generation = 0;
  Completer<void>? _idle;

  void add(String sentence) {
    final text = sentence.trim();
    if (text.isEmpty) return;
    _queue.add(text);
    if (!_running) {
      _running = true;
      _idle = Completer<void>();
      unawaited(_drain(_generation));
    }
  }

  Future<void> _drain(int generation) async {
    try {
      while (_queue.isNotEmpty && generation == _generation) {
        final next = _queue.removeFirst();
        try {
          await _tts.speak(next);
        } on SpeechUnavailableException {
          _queue.clear(); // the text stays on screen; do not retry a broken voice per sentence
        }
      }
    } finally {
      if (generation == _generation) {
        _running = false;
        _idle?.complete();
      }
    }
  }

  /// Completes when everything queued has been spoken (or stopped).
  Future<void> get idle => _idle?.future ?? Future<void>.value();
  bool get speaking => _running;

  Future<void> stop() async {
    _generation++;
    _queue.clear();
    final wasRunning = _running;
    _running = false;
    await _tts.stop();
    if (wasRunning) _idle?.complete();
  }
}
