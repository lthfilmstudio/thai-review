import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchBreakdown, fetchSentences, renderBreakdownHtml, wireSentenceButton } from '../src/sentence.js';

const word = 'กินข้าว';
const example = { thai: 'กินปลา', zh: '吃魚', karaoke: 'gin pla' };
const breakdown = {
  chunks: [{ thai: 'กิน', zh: '吃' }, { thai: 'ข้าว', zh: '飯' }],
  pattern: '動詞 + 食物', usage: '口語',
  examples: [example, { thai: 'กินไข่', zh: '吃蛋', karaoke: 'gin khai' }],
};

test('拆句、造句分開快取，合併同時送出的請求，24 小時後更新', async t => {
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const store = new Map();
  const original = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: k => store.delete(k),
  };
  t.after(() => { globalThis.localStorage = original; });
  const network = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const body = JSON.parse(opts.body);
    assert.equal(body.word, word);
    if (body.mode === 'breakdown') return Response.json({ breakdown });
    assert.equal(body.count, 3);
    return Response.json({ sentences: [example] });
  });
  assert.deepEqual(await Promise.all([fetchBreakdown(word), fetchBreakdown(word)]), [breakdown, breakdown]);
  assert.deepEqual(await fetchSentences(word), [example]);
  const fresh = await import('../src/sentence.js?restart');
  assert.deepEqual(await fresh.fetchBreakdown(word), breakdown);
  assert.equal(network.mock.callCount(), 2);
  clock.mock.mockImplementation(() => now + 86400000);
  await fetchBreakdown(word);
  assert.equal(network.mock.callCount(), 3);
});

test('所有 AI 欄位以純文字顯示，例句有兩顆播放鈕', () => {
  const html = renderBreakdownHtml({
    ...breakdown, chunks: [{ thai: '<img>', zh: '<script>' }], pattern: '<b>', usage: '<i>',
    examples: [example, { ...example, thai: '<svg>' }],
  });
  assert.doesNotMatch(html, /<img>|<script>|<b>|<i>|<svg>/);
  assert.match(html, /&lt;img&gt;/);
  assert.equal(html.match(/class="sent-play"/g).length, 2);
});

test('異常回覆不快取，可重試、收合，點擊不翻卡', async t => {
  const replies = [{ breakdown }, { breakdown: { ...breakdown, chunks: [{ thai: 'กิน', zh: '吃' }] } }];
  const network = t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  let click;
  const attrs = new Map();
  const btn = {
    addEventListener(type, handler) { click = () => handler({ stopPropagation() {} }); },
    getAttribute: key => attrs.get(key),
    setAttribute: (key, value) => attrs.set(key, value),
  };
  const list = { addEventListener() {}, querySelectorAll: () => [] };
  wireSentenceButton(btn, list, 'กิน', { breakdown: true });
  await click();
  assert.match(list.innerHTML, /拆解失敗/);
  assert.equal(btn.disabled, false);
  await click();
  assert.match(list.innerHTML, /句型與替換/);
  assert.equal(attrs.get('aria-expanded'), 'true');
  await click();
  assert.equal(list.innerHTML, '');
  assert.equal(network.mock.callCount(), 2);
});
