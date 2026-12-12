import test from 'node:test';
import assert from 'node:assert/strict';
import { state } from '../src/state.js';

test('鎖屏自動準備只跑最新設定，避免洩題、失敗重送和全部混合誤下載', async t => {
  const nodes = new Map();
  const getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, { addEventListener() {}, setAttribute() {} });
    return nodes.get(id);
  };
  const requests = [];
  const mediaSession = {};
  const globals = {
    document: { getElementById },
    localStorage: { getItem: key => key.endsWith('playback-mode') ? 'lock' : null },
    navigator: { mediaSession },
    window: { MediaMetadata: true },
    MediaMetadata: class { constructor(info) { Object.assign(this, info); } },
    fetch: async path => { requests.push(path); return new Response(null, { status: 503 }); },
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  const { renderListenMode } = await import('../src/listen.js?auto');
  const cards = [{ thai: 'ทดสอบ', karaoke: 'thot sop', zh: '測試' }];
  state.lessons = [{ id: 'one', title: '第一課', cards }];
  state.currentLessonId = 'one';
  state.mode = 'listen';
  state.settings.recallGap = 'auto';
  const el = {};
  const draw = () => renderListenMode(el, cards, draw, { workspaceId: 'test' });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  draw();
  await flush();
  assert.doesNotMatch(el.innerHTML, /ทดสอบ|thot sop/);
  assert.match(el.innerHTML, /aria-pressed="true" data-recall="auto">智慧/);
  assert.equal(mediaSession.metadata.title, '第一課');
  assert.doesNotMatch(JSON.stringify(mediaSession.metadata), /ทดสอบ|thot sop/);
  state.settings.rate = 0.8;
  draw();
  await flush();
  draw();
  t.mock.timers.tick(600);
  await flush();
  assert.deepEqual(requests, ['audio-manifest.json']);
  assert.equal(getElementById('lPlay').textContent, '重試');
  draw();
  state.currentLessonId = '__ALL__';
  state.settings.recallGap = 0;
  draw();
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(mediaSession.metadata.title, cards[0].thai);
  assert.equal(getElementById('lPlay').textContent, '準備');
});
