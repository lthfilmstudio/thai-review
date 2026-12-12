import test from 'node:test';
import assert from 'node:assert/strict';
import { state } from '../src/state.js';
import { speakWithPromise, cancelSpeech, buildListenCycle, getCachedCycle, downloadLessonAudio } from '../src/tts.js';
import { prepareLockListenSession } from '../src/listen-lock.js';

const flush = () => new Promise(resolve => setImmediate(resolve));

test('老師原音依卡片原課次選擇，換卡會取消，缺音或播放失敗才改播合成音', async t => {
  const original = state.settings;
  state.settings = { preferReal: true, rate: 1, repeat: 1, gap: 0 };
  t.after(() => { cancelSpeech(); state.settings = original; });
  const card = { thai: 'ไทย', tts_prompt: 'ไทย!', _lessonId: 'real' };
  const other = { ...card, _lessonId: 'other' };
  const requests = [], played = [];
  let resolveTiming;
  const globals = {
    location: { href: 'https://test.invalid/' },
    Audio: class {
      play() { played.push(this); return Promise.resolve(); }
      pause() {}
    },
    fetch: async url => {
      requests.push(url);
      if (url === 'real-manifest.json') return Response.json({ lessons: { real: { timing: 'timing.json' } } });
      if (url === 'timing.json') return new Promise(resolve => { resolveTiming = resolve; });
      if (url === 'audio-manifest.json') return Response.json({ items: [{ tts_prompt: 'ไทย!', path: 'fallback.mp3' }] });
      if (url === 'class.mp3' || url === 'https://test.invalid/fallback.mp3') return new Response('audio');
      throw new Error('unexpected ' + url);
    },
    AudioContext: class { decodeAudioData() { return { duration: 0.25 }; } },
    OfflineAudioContext: class {
      constructor(_, length) { this.length = length; }
      decodeAudioData() { return this.createBuffer(1, 24000, 24000); }
      createBuffer(_, length, sampleRate) {
        return { length, sampleRate, duration: length / sampleRate, copyToChannel() {}, getChannelData: () => new Float32Array(length) };
      }
      createBufferSource() { return { connect() {}, start() {} }; }
      createOscillator() { return { frequency: {}, connect: dest => dest, start() {} }; }
      createGain() { return { gain: {}, connect() {} }; }
      startRendering() { return this.createBuffer(1, this.length, 24000); }
    },
    Worker: class {
      postMessage() { this.onmessage({ data: { blob: new Blob(['test']) } }); }
      terminate() {}
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }

  const stale = speakWithPromise(card);
  await flush();
  cancelSpeech();
  resolveTiming(Response.json({ files: ['class.mp3'], items: { ไทย: [0, 0, 750], ดี: [0, 0, 500] } }));
  assert.equal(await stale, 0);
  await flush();
  assert.equal(played.length, 0);
  await downloadLessonAudio([card]);
  const cycle = await buildListenCycle(card);
  assert.equal(cycle.timeline[0].durMs, 750);
  assert.equal(getCachedCycle(other), null);
  const speaking = speakWithPromise(card);
  await flush();
  assert.match(played[0].src, /^blob:/);
  assert.deepEqual(requests, ['real-manifest.json', 'timing.json', 'class.mp3']);
  played[0].onerror();
  await flush();
  assert.equal(played[1].src, 'https://test.invalid/fallback.mp3');
  played[1].duration = 0.25;
  played[1].onended();
  assert.equal(await speaking, 250);

  state.settings.preferReal = false;
  assert.equal(getCachedCycle(card), null);
  assert.equal((await buildListenCycle(card)).timeline[0].durMs, 250);
  const lock = await prepareLockListenSession([card, { thai: 'ดี', _lessonId: 'real' }, other], {
    automatic: true, preferReal: true, gap: 0,
  });
  assert.deepEqual(lock.entries.map(e => e.totalMs), [750, 500, 250]);
  assert.ok(!requests.some(path => path.includes('workers.dev')));
});
