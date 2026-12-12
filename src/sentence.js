/* AI 造句模組。
   主路徑：lth-tts-proxy Worker /sentence → Gemini 2.5 Flash → 3 個泰文例句
   client 端 cache：同一個詞短期內已造過就不再 fetch（in-memory + localStorage 24h）。
   失敗時顯示錯誤訊息，不影響主卡片功能。 */

import { speakCard } from './tts.js';
import { escapeHtml } from './ui.js';

const SENTENCE_API = 'https://thai-tts.lthfilmstudio.workers.dev/sentence';
const SENTENCE_LS_PREFIX = 'thai-review-sentence-';
const SENTENCE_LS_TTL_MS = 24 * 60 * 60 * 1000; // 24 小時

const SVG_PLAY = '<svg width="10" height="10" viewBox="0 0 12 12"><path d="M3 2 L9 6 L3 10 Z" fill="currentColor"/></svg>';
const SVG_SPARK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/></svg>';

const memCache = new Map();
const pending = new Map();

function lsGet(key) {
  try {
    const obj = memCache.get(key) || JSON.parse(localStorage.getItem(key));
    if (!obj) return null;
    if (!Number.isFinite(obj.ts) || Date.now() - obj.ts >= SENTENCE_LS_TTL_MS) {
      memCache.delete(key);
      localStorage.removeItem(key);
      return null;
    }
    memCache.set(key, obj);
    return obj.sentences;
  } catch {
    return null;
  }
}

function lsSet(key, sentences) {
  const entry = { ts: Date.now(), sentences };
  memCache.set(key, entry);
  try {
    localStorage.setItem(key, JSON.stringify(entry));
  } catch {
    // localStorage 滿了忽略，下次再 fetch 就好
  }
}

export async function fetchSentences(word, count = 3) {
  if (!word) return [];
  return fetchResult(SENTENCE_LS_PREFIX + word, { word, count }, data => Array.isArray(data));
}

export async function fetchBreakdown(word) {
  const thai = word.trim();
  if (!/[ก-ฮ]/u.test(thai)) throw new Error('找不到泰文原句');
  if (thai.length > 200) throw new Error('原句超過 200 字元');
  const valid = s => typeof s === 'string' && s.trim().length > 0;
  return fetchResult('thai-review-breakdown-v1-' + thai, { word: thai, mode: 'breakdown' }, value =>
    valid(value?.pattern) && valid(value.usage) && Array.isArray(value.chunks)
    && value.chunks.every(c => valid(c?.thai) && valid(c.zh))
    && value.chunks.map(c => c.thai).join('').replace(/\s/g, '') === thai.replace(/\s/g, '')
    && Array.isArray(value.examples) && value.examples.length === 2
    && value.examples.every(e => valid(e?.thai) && valid(e.zh) && valid(e.karaoke)));
}

async function fetchResult(key, body, validate) {
  const cached = lsGet(key);
  if (validate(cached)) return cached;
  if (pending.has(key)) return pending.get(key);
  const request = requestResult(body, validate).then(value => {
    lsSet(key, value);
    return value;
  }).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

async function requestResult(body, validate) {
  const res = await fetch(SENTENCE_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(res.status === 429 ? '請稍等一分鐘再試' : '服務暫時無法使用');
  const data = await res.json();
  const value = body.mode === 'breakdown' ? data?.breakdown : data?.sentences;
  if (!validate(value)) throw new Error('回傳格式異常');
  return value;
}

/* 把例句陣列 render 成 HTML 字串。每句包含可播放的泰文 + 拼音 + 中譯。 */
export function renderSentencesHtml(sentences) {
  return sentences
    .map(
      (s, i) => `
        <div class="sent-item" data-i="${i}">
          <div class="sent-thai-row">
            <button class="sent-play" aria-label="播放" data-i="${i}">${SVG_PLAY}</button>
            <span class="sent-thai">${escapeHtml(s.thai || '')}</span>
          </div>
          <div class="sent-karaoke">${escapeHtml(s.karaoke || '')}</div>
          <div class="sent-zh">${escapeHtml(s.zh || '')}</div>
        </div>
      `,
    )
    .join('');
}

export function renderBreakdownHtml(result) {
  return `
    <div class="sent-explanation"><strong>分段看意思</strong>
      ${result.chunks.map(c => `<div class="sent-chunk"><span lang="th">${escapeHtml(c.thai)}</span><span>${escapeHtml(c.zh)}</span></div>`).join('')}
    </div>
    <div class="sent-explanation"><strong>句型與替換</strong>${escapeHtml(result.pattern)}</div>
    <div class="sent-explanation"><strong>語氣與用法</strong>${escapeHtml(result.usage)}</div>
    <div class="sent-explanation"><strong>替換練習 · AI 例句</strong></div>
    ${renderSentencesHtml(result.examples)}`;
}

export function wireSentenceButton(btn, container, word, { breakdown = false } = {}) {
  const label = breakdown ? '拆這句' : '造 3 句';
  container.addEventListener('click', ev => ev.stopPropagation());
  btn.addEventListener('click', async (e) => {
    e.stopPropagation(); // 不要觸發卡片翻面
    if (!word || btn.disabled) return;
    if (btn.getAttribute('aria-expanded') === 'true') {
      container.innerHTML = '';
      btn.setAttribute('aria-expanded', 'false');
      btn.innerHTML = `${SVG_SPARK}<span>${label}</span>`;
      return;
    }

    btn.disabled = true;
    btn.innerHTML = `${SVG_SPARK}<span>載入中…</span>`;
    container.innerHTML = `<div class="sent-loading">${breakdown ? 'AI 拆解中…' : 'AI 造句中…'}</div>`;

    try {
      const result = breakdown ? await fetchBreakdown(word) : await fetchSentences(word, 3);
      const sentences = breakdown ? result.examples : result;
      container.innerHTML = breakdown ? renderBreakdownHtml(result) : renderSentencesHtml(result);
      btn.setAttribute('aria-expanded', 'true');
      btn.innerHTML = `${SVG_SPARK}<span>收合${breakdown ? '拆解' : '例句'}</span>`;
      container.scrollIntoView?.({ block: 'nearest' });

      // 為每個 sent-play 接 click → 唸該句
      container.querySelectorAll('.sent-play').forEach((playBtn) => {
        playBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const idx = Number(playBtn.dataset.i);
          const card = { thai: sentences[idx]?.thai || '' };
          speakCard(card);
        });
      });

      // 點泰文整段也唸
      container.querySelectorAll('.sent-thai').forEach((span, idx) => {
        span.addEventListener('click', (ev) => {
          ev.stopPropagation();
          speakCard({ thai: sentences[idx]?.thai || '' });
        });
      });

    } catch (err) {
      container.innerHTML = `<div class="sent-error">${breakdown ? '拆解' : '造句'}失敗：${escapeHtml(err.message || '請稍後再試')}</div>`;
      btn.innerHTML = `${SVG_SPARK}<span>重試${breakdown ? '拆解' : '造句'}</span>`;
    } finally {
      btn.disabled = false;
    }
  });
}

export const SVG_SPARK_ICON = SVG_SPARK;
