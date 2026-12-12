/* 字卡模式 render。翻面走 .card-inner 整層旋轉
   （prefers-reduced-motion 時在 CSS 改 cross-fade）。
   reverse=true：正面先只有播放鈕，按「顯示中文」才淡入中文；泰文在背面。 */

import { state, isFavorite, toggleFavorite, srsEntryOf, cardKey } from './state.js';
import { speakCard, cancelSpeech, isCurrentPlaybackGeneration, playUrlWithPromise, zhLessonIdOf, hasRealAudio, getRealAudioUrl, getZhAudioUrl, speakTextWithPromise } from './tts.js';
import { escapeHtml } from './ui.js';
import { wireSentenceButton, SVG_SPARK_ICON } from './sentence.js';
import { nextReview, formatNextReview } from './srs.js';

const SVG_PLAY = '<svg width="10" height="10" viewBox="0 0 12 12"><path d="M3 2 L9 6 L3 10 Z" fill="currentColor"/></svg>';

const SVG_CHEV_L = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>';
const SVG_CHEV_R = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>';
const SVG_EXT = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14L21 3"/></svg>';
const SVG_EDIT = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
const SVG_REAL_AUDIO = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="4 9 8 9 12 5 12 19 8 15 4 15 4 9"/><path d="M16 8a5 5 0 0 1 0 8"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
const SVG_STAR_OUTLINE = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
const SVG_STAR_FILLED = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';

let cardAudioRenderGeneration = 0;
const RECALL_KEY = 'thai-review-reverse-recall';
let recallEnabled = false;
try { recallEnabled = localStorage.getItem(RECALL_KEY) === '1'; } catch { /* 裝置偏好可省略 */ }
let recallCard = null;

// 只提示開頭一至兩個字素，保留聲調符號，至少留一個實字給自己想。
export function thaiHint(text) {
  const thai = String(text || '').trim().split('/')[0].trim().replace(/[^\p{L}\p{N}\p{M}]+$/u, '');
  const units = typeof Intl.Segmenter === 'function'
    ? Array.from(new Intl.Segmenter('th').segment(thai), part => part.segment)
    : thai.match(/\P{M}\p{M}*/gu) || [];
  if (units.length < 2) return '';
  return units.slice(0, units.length >= 5 ? 2 : 1).join('').trim() + '…';
}

function clearRecallCard() {
  if (!recallCard) return;
  recallCard = null;
  cancelSpeech();
}

async function playChinese(card, loadZh, speak) {
  const current = recallCard;
  const generation = cancelSpeech();
  current.generation = generation;
  const url = await loadZh(card.zh, zhLessonIdOf(card)).catch(() => null);
  if (current !== recallCard || state.flipped || !isCurrentPlaybackGeneration(generation)) return;
  // 找不到預錄音時只用裝置內建語音，避免切卡自動觸發雲端合成。
  const duration = await speak({ text: card.zh, lang: 'zh-TW', presetUrl: url, preferBaked: false, allowWorker: false });
  if (current !== recallCard || state.flipped || current.generation !== generation) return;
  const message = document.getElementById('recallStatus');
  if (message) message.textContent = duration ? '換你說泰文' : '請點播放或顯示中文';
}

// 每次卡片 render 都作廢前一張卡尚未完成的真人音檔 lookup。
export function beginCardAudioRender() {
  cardAudioRenderGeneration += 1;
  return cardAudioRenderGeneration;
}

export function isCurrentCardAudioRender(generation) {
  return generation === cardAudioRenderGeneration;
}

export function invalidateCardAudioRender() {
  cardAudioRenderGeneration += 1;
  clearRecallCard();
}

function youglishUrl(thai) {
  // YouGlish 後端（Tomcat）擋 encoded slash，而泰文資料常有 "ค่ะ / ครับ" 這種男女變體；
  // 取 / 前第一段當搜尋詞最乾淨（是完整片語，搜得到真人影片）。
  const term = (thai || '').split('/')[0].trim();
  return 'https://youglish.com/pronounce/' + encodeURIComponent(term) + '/thai';
}

function zhFrontHtml(card) {
  return `
    <div class="zh" style="font-size:clamp(22px,4.2vw,30px)">${escapeHtml(card.zh)}</div>
    ${card.note ? `<div class="zh-note">（${escapeHtml(card.note)}）</div>` : ''}
  `;
}

function frontBody(card, reverse, zhRevealed, recall) {
  if (recall) {
    const hint = thaiHint(card.thai);
    const hasZh = !!card.zh?.trim();
    return `
      <div class="thai-stack">
        ${hasZh ? `<button class="play-btn play-btn-lg" id="playFront" aria-label="播放中文">${SVG_PLAY}</button>` : ''}
        <div id="recallStatus" role="status">${hasZh ? '聽中文，說泰文' : '這張卡沒有中文，可翻面聽泰文'}</div>
        <div class="recall-tools">
          ${hasZh && !zhRevealed ? '<button class="yg-btn" id="zhRevealBtn">顯示中文</button>' : ''}
          ${hint ? `<button class="yg-btn" id="thaiHintBtn">${recallCard.hinted ? escapeHtml(hint) : '提示首字'}</button>` : ''}
        </div>
        <div class="zh-reveal-slot" id="zhRevealSlot">${zhRevealed ? zhFrontHtml(card) : ''}</div>
        <button class="yg-btn" id="checkThaiBtn">${SVG_PLAY} 播泰文對答案</button>
      </div>
    `;
  }
  if (reverse) {
    return `
      <div class="thai-stack">
        <button class="play-btn play-btn-lg" id="playFront" aria-label="播放泰文">${SVG_PLAY}</button>
        <div class="zh-reveal-slot" id="zhRevealSlot">
          ${zhRevealed ? zhFrontHtml(card) : '<button class="yg-btn zh-reveal-btn" id="zhRevealBtn">顯示中文</button>'}
        </div>
      </div>
    `;
  }
  return `
    <div class="thai-stack">
      <div class="thai-main">${escapeHtml(card.thai)}</div>
      <div class="thai-sub-text">${escapeHtml(card.thai)}</div>
    </div>
  `;
}

function backBody(card, reverse) {
  if (reverse) {
    // 反向的「答案面」＝ 泰文 + 拼音（中文已在正面，不再重複）
    return `
      <div class="thai-stack">
        <div class="thai-main">${escapeHtml(card.thai)}</div>
        <div class="thai-sub-text">${escapeHtml(card.thai)}</div>
      </div>
      <div class="karaoke">${escapeHtml(card.karaoke)}</div>
    `;
  }
  return `
    <div class="thai-stack">
      <div class="thai-main thai-back">${escapeHtml(card.thai)}</div>
      <div class="thai-sub-text">${escapeHtml(card.thai)}</div>
    </div>
    <div class="karaoke">${escapeHtml(card.karaoke)}</div>
    <div class="divider"></div>
    <div class="zh">${escapeHtml(card.zh)}${card.note ? `<br><span class="zh-note">（${escapeHtml(card.note)}）</span>` : ''}</div>
  `;
}

export function renderCardMode(el, cards, rerender, opts = {}) {
  const audioRenderGeneration = beginCardAudioRender();
  const reverse = !!opts.reverse;
  const realAudioAvailable = opts.hasRealAudio || hasRealAudio;
  const realAudioUrlLoader = opts.getRealAudioUrl || getRealAudioUrl;
  const playAudioUrl = opts.playAudioUrl || playUrlWithPromise;
  const i = state.cardIndex;
  const card = cards[i];
  const pct = Math.round(((i + 1) / cards.length) * 100);
  const tag = card.type === 'sentence' ? 'EXAMPLE' : 'VOCAB';

  // 換到別張卡就把中文蓋回去；同一張卡重畫（同步、原音索引載完）維持打開
  const zhRevealKey = card._cardKey || cardKey(card);
  const recall = reverse && recallEnabled;
  const promptKey = recall ? JSON.stringify([state.currentLessonId, i, zhRevealKey, card.zh, card.thai]) : null;
  const newPrompt = recall && recallCard?.key !== promptKey;
  if (!recall || newPrompt) clearRecallCard();
  if (newPrompt) {
    recallCard = { key: promptKey, hinted: false };
    state.zhRevealedKey = null;
  }
  const playPrompt = () => playChinese(card, opts.getZhAudioUrl || getZhAudioUrl, opts.speakText || speakTextWithPromise);
  if (state.zhRevealedKey !== zhRevealKey) state.zhRevealedKey = null;
  const zhRevealed = reverse && state.zhRevealedKey !== null;

  // 預覽 4 個評分按下去後的間隔（給每顆 pill 帶 meta 文字）
  const cur = srsEntryOf(card) || {};
  const previewAgain = formatNextReview(nextReview('again', cur).interval);
  const previewHard = formatNextReview(nextReview('hard', cur).interval);
  const previewGood = formatNextReview(nextReview('good', cur).interval);
  const previewEasy = formatNextReview(nextReview('easy', cur).interval);

  const realAudioLessonId = zhLessonIdOf(card);
  const showRealAudio = realAudioAvailable(card.thai, realAudioLessonId);

  const showReviewHint = state.mode === 'card' || state.mode === 'reverse';
  const dueCount = Number(opts.dueCount || 0);
  const reviewHint = dueCount > 0
    ? `<div class="review-hint-title">今天有 ${dueCount} 張待複習</div>
       <div class="review-hint-sub">先練到期的字，再繼續新卡。</div>
       <button class="review-start-btn" data-start-review>開始</button>`
    : `<div class="review-hint-title">按重來 / 有點難 / 可以 / 很熟，系統會安排複習</div>
       <div class="review-hint-sub">評過的字會在適合的時間再次出現。</div>`;

  el.innerHTML = `
    ${showReviewHint ? `
      <div class="review-hint${dueCount > 0 ? ' due' : ''}">
        ${reviewHint}
      </div>
    ` : ''}
    ${reverse ? `
      <div class="seg reverse-modes" role="group" aria-label="中文練習方式">
        <button class="seg-btn${recall ? '' : ' active'}" id="listenThaiMode" aria-pressed="${!recall}">先聽泰文</button>
        <button class="seg-btn${recall ? ' active' : ''}" id="recallThaiMode" aria-pressed="${recall}">聽中反射</button>
      </div>` : ''}
    <div class="progress-row">
      <div class="progress-track"><div class="progress-bar" style="width:${pct}%"></div></div>
      <div class="progress-count">${i + 1} / ${cards.length}</div>
    </div>
    <div class="card-stage${state.flipped ? ' flipped' : ''}" id="cardStage">
      <div class="card-inner">
        <div class="card front${recall ? ' recall-front' : reverse ? ' listen-first' : ''}"${recall && state.flipped ? ' inert' : ''}>
          <div class="card-tag">${tag}</div>
          ${frontBody(card, reverse, zhRevealed, recall)}
          ${recall ? '' : '<div class="flip-hint">TAP CARD TO FLIP</div>'}
        </div>
        <div class="card back"${recall && !state.flipped ? ' inert' : ''}>
          <div class="card-tag">${tag}</div>
          ${backBody(card, reverse)}
          <div class="back-actions">
            <button class="play-btn" id="playBack" aria-label="播放">${SVG_PLAY}</button>
            ${showRealAudio ? `
              <button class="yg-btn real-audio-btn" id="realAudioBtn" aria-label="播放老師課堂原音">
                ${SVG_REAL_AUDIO}<span>課堂原音</span>
              </button>
            ` : ''}
            <a class="yg-btn" href="${youglishUrl(card.thai)}" target="_blank" rel="noopener noreferrer" aria-label="在 YouGlish 聽真人發音">
              ${SVG_EXT}<span>聽真人</span>
            </a>
            <button class="sent-btn" id="sentBtn" aria-label="AI 造例句">
              ${SVG_SPARK_ICON}<span>造 3 句</span>
            </button>
            <button class="sent-btn" id="breakdownBtn" aria-label="AI 拆這句" aria-controls="breakdownList" aria-expanded="false">
              ${SVG_SPARK_ICON}<span>拆這句</span>
            </button>
            <button class="edit-card-btn" data-edit-card-key="${escapeHtml(card._cardKey || '')}" aria-label="編輯">
              ${SVG_EDIT}<span>編輯</span>
            </button>
          </div>
          <div class="sent-list" id="breakdownList" aria-live="polite"></div>
          <div class="sent-list" id="sentList"></div>
        </div>
      </div>
    </div>
    <div class="grade-row" aria-label="評分">
      <button class="pill red" data-grade="again" aria-label="重來，明天再練">
        重來<span class="pill-meta">明天再練</span><span class="pill-time">${escapeHtml(previewAgain)}</span>
      </button>
      <button class="pill orange" data-grade="hard" aria-label="有點難，較快複習">
        有點難<span class="pill-meta">較快複習</span><span class="pill-time">${escapeHtml(previewHard)}</span>
      </button>
      <button class="pill neutral" data-grade="good" aria-label="可以，正常複習">
        可以<span class="pill-meta">正常複習</span><span class="pill-time">${escapeHtml(previewGood)}</span>
      </button>
      <button class="pill gold" data-grade="easy" aria-label="很熟，晚點再出現">
        很熟<span class="pill-meta">晚點再出現</span><span class="pill-time">${escapeHtml(previewEasy)}</span>
      </button>
    </div>
    <div class="ledger-status" data-ledger-status hidden role="status" aria-live="polite">
      <span data-ledger-status-text></span>
      <button type="button" class="ledger-status-action" data-ledger-retry hidden></button>
    </div>
    <div class="card-nav-row">
      <button class="nav-side-btn" id="cardPrev" aria-label="上一張">${SVG_CHEV_L}<span>上一張</span></button>
      <button class="fav-btn${isFavorite(card) ? ' on' : ''}" id="favBtn" aria-label="收藏">
        ${isFavorite(card) ? SVG_STAR_FILLED : SVG_STAR_OUTLINE}
      </button>
      <button class="fav-btn edit-nav-btn" data-edit-card-key="${escapeHtml(card._cardKey || '')}" aria-label="編輯這張卡">
        ${SVG_EDIT}
      </button>
      <button class="nav-side-btn" id="cardNext" aria-label="下一張"><span>下一張</span>${SVG_CHEV_R}</button>
    </div>
  `;

  const stage = document.getElementById('cardStage');
  function setRecall(enabled) {
    if (recall === enabled || document.body?.dataset.ledgerSaving) return;
    cancelSpeech();
    recallEnabled = enabled;
    try { localStorage.setItem(RECALL_KEY, enabled ? '1' : '0'); } catch { /* 本次仍可切換 */ }
    state.flipped = false;
    state.zhRevealedKey = null;
    rerender();
  }
  document.getElementById('listenThaiMode')?.addEventListener('click', () => setRecall(false));
  document.getElementById('recallThaiMode')?.addEventListener('click', () => setRecall(true));
  function flip() {
    state.flipped = !state.flipped;
    stage.classList.toggle('flipped', state.flipped);
    if (!recall) return;
    stage.querySelector('.front').inert = state.flipped;
    stage.querySelector('.back').inert = !state.flipped;
    if (state.flipped) speakCard(card);
    else if (card.zh?.trim()) void playPrompt();
    else cancelSpeech();
  }
  stage.addEventListener('click', e => {
    if (
      e.target.closest('.play-btn') ||
      e.target.closest('.real-audio-btn') ||
      e.target.closest('.yg-btn') ||
      e.target.closest('.sent-btn') ||
      e.target.closest('.edit-card-btn') ||
      e.target.closest('.sent-list')
    ) return;
    flip();
  });
  document.getElementById('checkThaiBtn')?.addEventListener('click', e => {
    e.stopPropagation();
    flip();
  });
  document.getElementById('thaiHintBtn')?.addEventListener('click', e => {
    e.stopPropagation();
    recallCard.hinted = !recallCard.hinted;
    e.currentTarget.textContent = recallCard.hinted ? thaiHint(card.thai) : '提示首字';
  });

  document.getElementById('playBack')?.addEventListener('click', e => {
    e.stopPropagation();
    speakCard(card);
  });

  document.getElementById('playFront')?.addEventListener('click', e => {
    e.stopPropagation();
    if (recall) void playPrompt();
    else speakCard(card);
  });
  if (newPrompt && !state.flipped && card.zh?.trim()) void playPrompt();

  // 顯示中文：只換 slot 內容並淡入，不整張重畫，重畫時已打開就直接顯示不再播動畫
  document.getElementById('zhRevealBtn')?.addEventListener('click', e => {
    e.stopPropagation();
    state.zhRevealedKey = zhRevealKey;
    if (recall) e.currentTarget.remove();
    const slot = document.getElementById('zhRevealSlot');
    slot.innerHTML = zhFrontHtml(card);
    slot.classList.add('zh-fade-in');
  });

  // 與 AI 語音共用互斥播放；lookup 期間的新點擊也會作廢舊請求。
  // 直接播原音 URL，失敗不切換 TTS，保留原音的速度與切點。
  document.getElementById('realAudioBtn')?.addEventListener('click', async e => {
    e.stopPropagation();
    const playbackGeneration = cancelSpeech();
    const url = await realAudioUrlLoader(card.thai, realAudioLessonId);
    if (!isCurrentCardAudioRender(audioRenderGeneration) || !isCurrentPlaybackGeneration(playbackGeneration)) return;
    if (!url) {
      console.warn('課堂原音載入失敗：', card.thai);
      return;
    }
    void playAudioUrl(url);
  });

  // AI 造句：傳卡片的泰文當 word；按下去 fetch、render；不影響翻面
  const sentBtn = document.getElementById('sentBtn');
  const sentList = document.getElementById('sentList');
  if (sentBtn && sentList) {
    wireSentenceButton(sentBtn, sentList, card.thai);
  }
  const breakdownBtn = document.getElementById('breakdownBtn');
  const breakdownList = document.getElementById('breakdownList');
  if (breakdownBtn && breakdownList) {
    wireSentenceButton(breakdownBtn, breakdownList, card.thai, { breakdown: true });
  }

  const favBtn = document.getElementById('favBtn');
  favBtn?.addEventListener('click', e => {
    e.stopPropagation();
    toggleFavorite(card, opts.storage);
    favBtn.classList.toggle('on');
    favBtn.innerHTML = isFavorite(card) ? SVG_STAR_FILLED : SVG_STAR_OUTLINE;
  });
}
