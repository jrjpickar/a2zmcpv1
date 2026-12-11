class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.playing = false;
    // The page says when a reply is playing. Then only clear, sustained speech counts, not the reply leaking back in.
    this.port.onmessage = ({ data }) => { if (data?.type === 'playback') { this.playing = Boolean(data.on); this.hot = 0; } };
    this.reset();
  }

  reset() {
    this.buffer = new Int16Array(192000);
    this.position = 0;
    this.hot = 0;
    this.quiet = 0;
    this.total = 0;
    this.count = 0;
    this.phase = 0;
    this.speaking = false;
    this.voiced = 0;
    this.level = 0;
    this.frames = 0;
    this.floor ??= 0.005;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel?.length) return true;
    let energy = 0;
    for (const sample of channel) energy += sample * sample;
    const volume = Math.sqrt(energy / channel.length);
    const loud = this.playing ? volume > Math.max(0.06, this.floor * 8) : volume > Math.max(0.014, this.floor * 3.2);
    // Track the noise floor. Loud-but-steady sound (fans, hum, TV) raises it slowly so it stops counting as speech.
    if (!this.speaking && !this.playing) this.floor = loud ? 0.999 * this.floor + 0.001 * volume : 0.995 * this.floor + 0.005 * volume;
    if (this.speaking) { this.level += volume; this.frames++; if (loud) this.voiced += channel.length; }
    this.hot = loud ? this.hot + channel.length : 0;
    this.quiet = loud ? 0 : this.quiet + channel.length;
    if (!this.speaking && this.hot >= sampleRate * (this.playing ? 0.3 : 0.045)) {
      this.speaking = true;
      this.port.postMessage({ type: 'onset' });
    }
    for (const sample of channel) {
      this.total += sample;
      this.count++;
      this.phase += 16000;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      this.buffer[this.position++] = Math.max(-1, Math.min(1, this.total / this.count)) * 32767;
      this.total = 0;
      this.count = 0;
      if (this.position === this.buffer.length) break;
    }
    if (!this.speaking && this.position > 3200) {
      this.buffer.copyWithin(0, this.position - 2400, this.position);
      this.position = 2400;
    }
    if (this.speaking && (this.quiet >= sampleRate * 0.36 || this.position === this.buffer.length)) {
      const full = this.position === this.buffer.length;
      const average = this.frames ? this.level / this.frames : 0;
      if (full) {
        // 12 s with no pause is background noise, not a question: learn it as the floor and drop it.
        this.floor = Math.max(this.floor, average / 2.5); // Threshold lands about 30% above the noise.
        this.port.postMessage({ type: 'noise' });
      } else if (this.voiced >= sampleRate * 0.25) {
        const samples = this.buffer.slice(0, this.position);
        this.port.postMessage({ type: 'utterance', samples, endedAt: currentTime - this.quiet / sampleRate }, [samples.buffer]);
      } else {
        this.port.postMessage({ type: 'noise' }); // Too short to be speech (clicks, bumps).
      }
      this.reset();
    }
    return true;
  }
}
registerProcessor('a2z-voice-capture', VoiceCapture);
