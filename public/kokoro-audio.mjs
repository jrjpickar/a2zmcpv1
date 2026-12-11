// GPU Kokoro can produce a quiet 4.8 kHz clock tone, its 9.6 kHz harmonic, DC offset,
// and an isolated burst at the end of its silent padding. Keep this off the CPU path.
function biquad(samples, b0, b1, b2, a1, a2) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    samples[i] = y;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
  }
}

export function cleanGpuAudio(input, rate) {
  if (!Number.isFinite(rate) || rate < 20000) throw new RangeError('Unsupported GPU audio rate.');
  for (const sample of input) if (!Number.isFinite(sample)) throw new Error('Invalid GPU audio.');
  const rms = (from, to) => {
    let energy = 0;
    for (let i = from; i < to; i++) energy += input[i] * input[i];
    return Math.sqrt(energy / Math.max(1, to - from));
  };
  let end = input.length;
  // Only discard an isolated terminal burst after sustained quiet padding. A word reaching
  // the end of the waveform fails the quiet-window check and is kept in full.
  if (end > rate * 0.2) {
    const quiet = rms(end - Math.round(rate * 0.12), end - Math.round(rate * 0.03));
    const terminal = rms(end - Math.round(rate * 0.02), end);
    if (quiet < 0.003 && terminal > Math.max(0.005, quiet * 8)) end -= Math.round(rate * 0.03);
  }
  const samples = new Float32Array(input.subarray(0, end));
  // Narrow notches preserve the voice and most high-frequency speech energy.
  for (const hz of [4800, 9600]) {
    const angle = 2 * Math.PI * hz / rate;
    const alpha = Math.sin(angle) / 50; // Q=25
    const a = 1 + alpha, b = -2 * Math.cos(angle) / a;
    biquad(samples, 1 / a, b, 1 / a, b, (1 - alpha) / a);
  }
  const angle = 2 * Math.PI * 25 / rate, c = Math.cos(angle);
  const alpha = Math.sin(angle) / Math.SQRT2, a = 1 + alpha;
  biquad(samples, (1 + c) / (2 * a), -(1 + c) / a, (1 + c) / (2 * a), -2 * c / a, (1 - alpha) / a);
  return samples;
}
