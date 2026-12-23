"""One CPU model, bounded audio cache, deterministic PCM output. No browser/GPU path."""
import io
import os
import wave
from collections import OrderedDict

import numpy as np


class SpeechEngine:
    def __init__(self, model=None, voice="am_michael"):
        self.voice = voice
        self.cache = OrderedDict()
        self.cache_bytes = 0
        if model is None:
            model_path = os.environ.get("TTS_MODEL", "/models/kokoro-v1.0.int8.onnx")
            if model_path.endswith(".pth"):
                from torch_engine import TorchVoice
                model = TorchVoice(model_path, os.environ["TTS_VOICES"], voice)
            else:
                import onnxruntime as ort
                from kokoro_onnx import Kokoro
                options = ort.SessionOptions()
                options.intra_op_num_threads = 1
                options.inter_op_num_threads = 1
                options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
                options.add_session_config_entry("session.intra_op.allow_spinning", "0")
                session = ort.InferenceSession(model_path, sess_options=options, providers=["CPUExecutionProvider"])
                model = Kokoro.from_session(session, os.environ.get("TTS_VOICES", "/models/voices-v1.0.bin"))
        self.model = model
        self.voices = set(model.get_voices()) if hasattr(model, "get_voices") else {voice}
        if voice not in self.voices:
            raise ValueError("Configured voice is unavailable")

    def synthesize(self, text, voice, speed=1.0):
        if voice not in self.voices:
            raise ValueError("Voice is unavailable")
        key = (voice, speed, " ".join(text.split()))
        if key in self.cache:
            self.cache.move_to_end(key)
            return self.cache[key], True
        samples, rate = self.model.create(key[2], voice=voice, speed=speed, lang="en-us")
        samples = np.asarray(samples, dtype=np.float32)
        if samples.ndim != 1 or not len(samples) or rate != 24000 or not np.isfinite(samples).all():
            raise ValueError("Invalid speech waveform")
        if np.max(np.abs(samples)) > 1.01:
            raise ValueError("Invalid speech amplitude")
        # Trim model padding rather than queuing silence between streamed pieces. Keep margins
        # around low-level consonants; this does not filter or alter the spoken waveform.
        active = np.flatnonzero(np.abs(samples) >= 0.003)
        if not len(active):
            raise ValueError("Empty speech waveform")
        first = max(0, int(active[0]) - round(rate * 0.02))
        last = min(len(samples), int(active[-1]) + 1 + round(rate * 0.08))
        samples = samples[first:last]
        output = io.BytesIO()
        with wave.open(output, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(rate)
            wav.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
        audio = output.getvalue()
        if len(audio) <= 750000:
            self.cache[key] = audio
            self.cache_bytes += len(audio)
            while len(self.cache) > 32 or self.cache_bytes > 8 * 1024 * 1024:
                _, removed = self.cache.popitem(last=False)
                self.cache_bytes -= len(removed)
        return audio, False

    def warm(self):
        for text in ["One moment.", "Yes, I received your words.", "What do you need?"]:
            self.synthesize(text, self.voice)
