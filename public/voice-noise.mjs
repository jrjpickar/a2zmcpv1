// Whisper invents short phrases from silence and noise. Treat those as no speech.
const NOISE = new Set(['', 'you', 'thank you', 'thanks', 'thank you very much', 'thanks for watching', 'thank you for watching',
  'bye', 'bye bye', 'okay', 'ok', 'uh', 'um', 'hmm', 'mm', 'oh', 'so', 'the', 'yeah', 'subtitles by the amaraorg community']);
export function isNoiseTranscript(text) {
  const words = String(text || '').toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim();
  return NOISE.has(words);
}
