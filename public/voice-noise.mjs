// Whisper invents short phrases from silence and noise. Treat those as no speech.
const NOISE = new Set(['', 'you', 'thank you', 'thanks', 'thank you very much', 'thanks for watching', 'thank you for watching',
  'bye', 'bye bye', 'okay', 'ok', 'uh', 'um', 'hmm', 'mm', 'oh', 'so', 'the', 'yeah', 'subtitles by the amaraorg community']);
const words = text => String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(Boolean);
// Browser recognition hears Jose's own voice through the speakers. Text that is mostly words Jose is saying is an echo, not the caller.
export function isEcho(heard, spoken) {
  const said = new Set(words(spoken));
  const got = words(heard);
  return got.length > 0 && got.filter(word => said.has(word)).length / got.length >= 0.7;
}
// Enough to count as a real interruption: two or more words that are not noise and not Jose's echo.
export function isInterruption(heard, spoken) {
  return words(heard).length >= 2 && !isNoiseTranscript(heard) && !isEcho(heard, spoken);
}
export function isNoiseTranscript(text) {
  const words = String(text || '').toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim();
  return NOISE.has(words);
}
