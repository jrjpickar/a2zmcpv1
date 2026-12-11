"""Official Kokoro model and English pipeline on native CPU, using local model/voice files."""
import os
from pathlib import Path

import numpy as np
import torch
from kokoro import KModel, KPipeline


class TorchVoice:
    def __init__(self, model_path, voices_path, voice):
        torch.set_num_threads(min(4, os.cpu_count() or 1))
        if torch.get_num_interop_threads() != 1:
            torch.set_num_interop_threads(1)
        self.voice = voice
        self.voices_path = Path(voices_path)
        if self.voices_path.stem != voice:
            raise ValueError("The local voice file does not match the configured voice")
        self.model = KModel(repo_id="hexgrad/Kokoro-82M", config=str(Path(model_path).parent / "config.json"), model=model_path).to("cpu").eval()
        self.pipeline = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M", model=self.model, device="cpu")

    def get_voices(self):
        return [self.voice]

    def create(self, text, voice, speed=1.0, lang="en-us"):
        if voice != self.voice or lang != "en-us":
            raise ValueError("Unsupported local voice or language")
        with torch.inference_mode():
            pieces = [result.audio for result in self.pipeline(text, voice=str(self.voices_path), speed=speed) if result.audio is not None]
            audio = torch.cat(pieces).cpu().numpy() if pieces else np.array([], dtype=np.float32)
        return audio, 24000
