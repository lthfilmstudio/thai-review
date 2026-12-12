import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { prepareLockListenSession } from '../src/listen-lock.js';

// 以真正的 Worker 程式和本機 LAME WASM 驗證，僅模擬瀏覽器的傳訊與載入。
class LocalEncoder {
  constructor(url) {
    this.context = vm.createContext({
      ArrayBuffer, Uint8Array, Float32Array, Blob, WebAssembly,
      importScripts: path => vm.runInContext(readFileSync(new URL(path, url), 'utf8'), this.context),
      fetch: async path => new Response(readFileSync(new URL(path, url))),
      postMessage: data => this.onmessage({ data }),
    });
    this.context.self = this.context;
    vm.runInContext(readFileSync(url, 'utf8'), this.context);
  }

  postMessage(data, transfer) {
    this.context.onmessage({ data: structuredClone(data, { transfer }) });
  }

  terminate() {
    this.terminated = true;
  }
}

test('整堂課只 flush 一次，跨批次產生一條可定位的 64 kbps MP3', async () => {
  const url = new URL('../src/listen-encoder.js', import.meta.url);
  const encode = async lengths => {
    const worker = new LocalEncoder(url);
    let result;
    worker.onmessage = ({ data }) => { result = data; };
    for (let i = 0; i < lengths.length; i++) {
      const final = i === lengths.length - 1;
      await worker.context.onmessage({ data: { pcm: new Float32Array(lengths[i]), final } });
      assert.equal(result.error, undefined);
      if (!final) assert.equal(result.blob, undefined);
    }
    assert.equal(result.blob.type, 'audio/mpeg');
    return new Uint8Array(await result.blob.arrayBuffer());
  };
  const split = await encode([12017, 9900, 26083]);
  assert.deepEqual(split, await encode([48000]));
  // MPEG-2 Layer III，24 kHz，每幀 576 個取樣、192 bytes。
  assert.ok(split.length >= 16000 && split.length < 16800);
  for (let i = 0; i < split.length; i += 192) {
    assert.equal(split[i], 0xff);
    assert.equal(split[i + 1] & 0xfe, 0xf2);
    assert.equal(split[i + 2] & 0xfc, 0x84);
  }
});

test('從首卡準備超過 40 張，重試、取消都不留下未完成的音檔', async t => {
  const workers = [];
  const cards = Array.from({ length: 41 }, () => ({ thai: 'ไทย' }));
  let failed = false;
  const globals = {
    Worker: class extends LocalEncoder {
      constructor(url) {
        super(url);
        workers.push(this);
      }
    },
    location: { href: 'https://example.test/' },
    fetch: async path => {
      if (path === 'audio-manifest.json') {
        if (!failed) {
          failed = true;
          return new Response(null, { status: 503 });
        }
        return Response.json({ items: [{ thai: 'ไทย', path: 'thai.mp3' }] });
      }
      assert.equal(path, 'https://example.test/thai.mp3');
      return new Response('');
    },
    AudioContext: class {
      decodeAudioData() { return { duration: 0.10101 }; }
    },
    OfflineAudioContext: class {
      constructor(channels, samples, rate) {
        assert.equal(channels, 1);
        assert.equal(rate, 24000);
        this.samples = samples;
      }
      createBufferSource() { return { connect() {}, start() {} }; }
      startRendering() { return { getChannelData: () => new Float32Array(this.samples) }; }
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  await assert.rejects(prepareLockListenSession(cards), /503/);
  await assert.rejects(prepareLockListenSession([{ ...cards[0], zh: '泰文' }], {
    automatic: true,
  }), /第 1 張缺少中文音檔/);
  let cancelled = false;
  await assert.rejects(prepareLockListenSession(cards, {
    isCancelled: () => cancelled,
    onProgress: () => { cancelled = true; },
  }), { name: 'AbortError' });
  assert.ok(workers[0].terminated);
  const progress = [];
  const result = await prepareLockListenSession(cards, {
    startIndex: 8, limit: 40, gap: 0, repeat: 2,
    onProgress: (done, total) => progress.push([done, total]),
  });
  assert.equal(workers.length, 2);
  assert.ok(workers[1].terminated);
  assert.deepEqual(progress.at(-1), [41, 41]);
  assert.equal(result.count, 41);
  assert.equal(result.entries.length, 41);
  assert.equal(result.entries[0].cardIndex, 0);
  assert.equal(result.entries[40].cardIndex, 40);
  assert.ok(Math.abs(result.entries[40].timeline[2].startMs - 81 * 101.01) < 0.001);
  assert.ok(Math.abs(result.totalMs - 82 * 101.01) < 0.001);
  assert.ok(Math.abs(result.blob.size - result.totalMs * 8) < 800);
});
