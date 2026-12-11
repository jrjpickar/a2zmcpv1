import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanGpuAudio } from '../public/kokoro-audio.mjs';

const rate = 24000;
const magnitude = (samples, hz, from = 4800) => {
  let re = 0, im = 0;
  for (let i = from; i < samples.length; i++) {
    re += samples[i] * Math.cos(2 * Math.PI * hz * i / rate);
    im += samples[i] * Math.sin(2 * Math.PI * hz * i / rate);
  }
  return 2 * Math.hypot(re, im) / (samples.length - from);
};

test('GPU cleanup suppresses clock tones and DC while retaining the voice fundamental', () => {
  const input = Float32Array.from({ length: rate }, (_, i) => 0.02 + 0.1 * Math.sin(2 * Math.PI * 220 * i / rate)
    + 0.01 * Math.sin(2 * Math.PI * 4800 * i / rate) + 0.01 * Math.sin(2 * Math.PI * 9600 * i / rate));
  const original = input.slice();
  const cleaned = cleanGpuAudio(input, rate);
  assert.equal(cleaned.length, input.length);
  assert.deepEqual(input, original, 'caller PCM is not mutated');
  assert.ok(Math.abs(magnitude(cleaned, 220) - 0.1) < 0.002);
  assert.ok(magnitude(cleaned, 4800) < 0.0001);
  assert.ok(magnitude(cleaned, 9600) < 0.0001);
  const tail = cleaned.subarray(4800);
  assert.ok(Math.abs(tail.reduce((sum, v) => sum + v, 0) / tail.length) < 0.0001);
});

test('an isolated GPU burst after quiet padding is removed but speech reaching the end is retained', () => {
  const input = new Float32Array(rate);
  for (let i = 0; i < rate * 0.7; i++) input[i] = 0.1 * Math.sin(2 * Math.PI * 220 * i / rate);
  input.fill(0.2, rate - 200);
  assert.equal(cleanGpuAudio(input, rate).length, rate - 720);
  const speech = Float32Array.from({ length: rate }, (_, i) => 0.1 * Math.sin(2 * Math.PI * 220 * i / rate));
  assert.equal(cleanGpuAudio(speech, rate).length, rate);
});

test('GPU cleanup handles silence and rejects invalid waveforms', () => {
  const silent = cleanGpuAudio(new Float32Array(rate), rate);
  assert.ok(silent.every(value => value === 0));
  assert.throws(() => cleanGpuAudio(new Float32Array([NaN]), rate), /Invalid GPU audio/);
  assert.throws(() => cleanGpuAudio(new Float32Array([Infinity]), rate), /Invalid GPU audio/);
  assert.throws(() => cleanGpuAudio(new Float32Array(100), 0), /rate/);
});
