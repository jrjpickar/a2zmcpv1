"""One warmed Whisper model on the CPU. English, greedy decoding, no language detection: built for short call turns."""
import os


class SpeechEngine:
    def __init__(self, model=None):
        if model is None:
            from faster_whisper import WhisperModel
            model = WhisperModel(os.environ.get("STT_MODEL_DIR", "/models/base.en"), device="cpu", compute_type="int8",
                                 cpu_threads=int(os.environ.get("STT_THREADS", "2")), num_workers=1, local_files_only=True)
        self.model = model

    def warm(self):
        self.transcribe(bytes(32000))

    def transcribe(self, pcm):
        import numpy
        audio = numpy.frombuffer(pcm, dtype="<i2").astype(numpy.float32) / 32768
        segments, _ = self.model.transcribe(audio, language="en", beam_size=1, best_of=1, temperature=0.0,
                                            condition_on_previous_text=False, without_timestamps=True, vad_filter=False)
        # Whisper invents words over silence. It marks those segments itself.
        kept = [s.text.strip() for s in segments if not (s.no_speech_prob > 0.6 and s.avg_logprob < -1.0)]
        return " ".join(text for text in kept if text)[:1000]
