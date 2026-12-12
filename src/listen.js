/* 被動聽力模式：老師語音 → 跟讀空白 → 重複 N 次 → 下一張。
   手機背景 / 鎖屏播放：全程用 tts.js 的共用 <audio> 串聲音鏈，
   跟讀空白也是播真靜音音檔（不是 setTimeout），audio session 不會斷。 */

import { state, filteredCards, currentLesson, saveDeviceState } from './state.js';
import { prepareLockListenSession } from './listen-lock.js';
import { lockIdentity, readProgress, saveProgress, readLockFile, saveLockFile } from './listen-cache.js';
import { findLockPosition, recallDurationMs } from './listen-static.js';
import {
  CHINESE_VOICE,
  buildListenCycle,
  cancelSpeech,
  downloadLessonAudio,
  estimateTeacherMs,
  getCachedCycle,
  getPlaybackPositionMs,
  getZhAudioUrl,
  getSharedAudioElement,
  getSilenceUrl,
  isPlaybackStalled,
  logListenEvent,
  playSilenceWithPromise,
  playUrlWithPromise,
  prefetchSpeech,
  seekPlaybackTo,
  speakTextWithPromise,
  speakWithPromise,
  supportsCycleAssembly,
  unlockAudioPlayback,
  zhLessonIdOf,
} from './tts.js';
import { escapeHtml } from './ui.js';

let onAdvance = null;   // 切卡後的 callback（由 app.js 注入，用來重繪 UI）
let runVersion = 0;
let fillerRuns = 0;     // 背景中連續播過場空白的次數（保命機制）
let warming = false;
let dlState = null;     // { key, done, total, failed, running } 這堂課音檔下載進度
const PLAYBACK_MODE_KEY = 'thai-review-listen-playback-mode';
let playbackMode = 'normal';
try {
  playbackMode = localStorage.getItem(PLAYBACK_MODE_KEY) === 'lock' ? 'lock' : 'normal';
} catch { /* device preference is optional; boot must continue */ }
let lockSession = null;
let lockPreparing = false;
let lockStatus = '';
let lockContext = null;
const WARM_AHEAD = 20;  // 播放中預先拼好後面幾張卡（約 5 分鐘鎖屏糧倉）
const PLAYBACK_RATES = [0.6, 0.8, 1, 1.2];
const GAP_OPTIONS = ['auto', 1, 2, 3, 4];
const RECALL_OPTIONS = [0, 2, 4, 'auto'];

function phaseLabel(phase) {
  if (phase === 'meaning') return '中文提示';
  if (phase === 'recall') return '換你說泰文';
  return '老師泰文';
}

/* 按播放就把整堂課來源音檔抓下來，之後拼卡不碰網路。 */
function kickLessonDownload(cards) {
  const key = `${state.currentLessonId}|${state.settings.voiceProvider}|${state.settings.voice}|${state.settings.preferReal}`;
  if (dlState?.key === key && (dlState.running || dlState.done === dlState.total)) return;
  dlState = { key, done: 0, total: cards.length, failed: 0, running: true };
  renderDlStatus();
  void downloadLessonAudio(cards, (done, total, failed) => {
    if (dlState?.key !== key) return;
    Object.assign(dlState, { done, total, failed });
    renderDlStatus();
  }).then(r => {
    if (dlState?.key !== key) return;
    dlState.running = false;
    logListenEvent(`lesson-audio ${r.done - r.failed}/${r.total} ready${r.failed ? ` (${r.failed} failed)` : ''}`);
    renderDlStatus();
  });
}

function renderDlStatus() {
  const el = document.getElementById('listenDlStatus');
  if (!el || !dlState) return;
  const ok = dlState.done - dlState.failed;
  el.textContent = dlState.running
    ? `下載中 ${dlState.done}/${dlState.total}`
    : `${ok}/${dlState.total} 已備妥${dlState.failed ? `（${dlState.failed} 失敗）` : ''}`;
}

/* 播放中把後面幾張卡的循環先拼好（趁還有網路 / 還沒被凍結）。 */
async function warmUpcomingCycles(cards, version) {
  if (warming || !supportsCycleAssembly()) return;
  warming = true;
  try {
    for (let i = 1; i <= Math.min(WARM_AHEAD, cards.length - 1); i++) {
      if (!state.listen.playing || version !== runVersion) return;
      const card = cards[(state.cardIndex + i) % cards.length];
      if (!card || getCachedCycle(card)) continue;
      try {
        await buildListenCycle(card);
      } catch (e) {
        logListenEvent(`warm-fail +${i} ${e?.name || e?.message || e}`);
      }
    }
  } finally {
    warming = false;
  }
}

function lockRecallEnabled() {
  return playbackMode === 'lock' && (state.settings.recallGap === 'auto' || state.settings.recallGap > 0);
}

function listenAnswerHtml(card, phase) {
  const hide = lockRecallEnabled() && card.zh?.trim() && phase !== 'teacher' && phase !== 'repeat';
  return `
    <div class="listen-body">
      ${hide ? '<div class="listen-kara">先試著說出泰文</div>' : `
        <div class="thai-main thai-listen">${escapeHtml(card.thai)}</div>
        <div class="thai-sub-text">${escapeHtml(card.thai)}</div>`}
    </div>
    ${hide ? '' : `<div class="listen-kara">${escapeHtml(card.karaoke)}</div>`}
  `;
}

export function renderListenMode(el, cards, advanceCb, storage) {
  onAdvance = advanceCb;
  if (playbackMode === 'lock') configureLock(cards, storage?.workspaceId);

  const i = state.cardIndex;
  const card = cards[i];
  const rep = state.settings.repeat;
  const curRep = state.listen.repeatCount;
  const phase = playbackMode === 'lock'
    ? (lockSession && findLockPosition(lockSession.entries, lockSession.resumeMs)?.segment?.phase) || 'meaning'
    : state.listen.phase;

  el.innerHTML = `
    <div class="listen-wrap">
      <div class="listen-card">
        <div class="listen-info">第 ${i + 1} / ${cards.length} · 重複 ${Math.min(curRep + 1, rep)}/${rep}</div>
        <div id="listenAnswer">${listenAnswerHtml(card, phase)}</div>
        <div class="listen-zh">${escapeHtml(card.zh)}</div>
        <div class="listen-divider"></div>
        <div class="phase-row"><div class="phase-dot teacher"></div><div class="phase-label" id="phaseTeacherLabel">${phaseLabel(phase)}</div></div>
        <div class="phase-track"><div class="phase-fill teacher" id="barT"></div></div>
        <div class="phase-row"><div class="phase-dot repeat"></div><div class="phase-label">換你跟讀</div></div>
        <div class="phase-track"><div class="phase-fill repeat" id="barR"></div></div>
        <div class="listen-spacer"></div>
        ${playbackMode === 'lock' && lockSession ? `
          <div class="listen-position">
            <span id="lockElapsed">${clockText(lockSession.resumeMs)}</span>
            <input type="range" id="lockPosition" aria-label="整課播放位置" min="0"
              max="${lockSession.totalMs - 1}" step="1" value="${lockSession.resumeMs}">
            <span>${clockText(lockSession.totalMs)}</span>
          </div>` : ''}
        <div class="listen-controls">
          <button class="l-btn" id="lPrev" aria-label="上一張">◀◀</button>
          <button class="l-main" id="lPlay" aria-label="${mainButtonAria()}">${mainButtonLabel()}</button>
          <button class="l-btn" id="lNext" aria-label="下一張">▶▶</button>
        </div>
      </div>
      <div class="listen-settings">
        <div class="setting-row">
          <div class="setting-label">播放模式</div>
          <div class="listen-rate-seg" id="listenPlaybackSeg">
            <button class="listen-rate-btn ${playbackMode === 'normal' ? 'active' : ''}" data-playback="normal">一般</button>
            <button class="listen-rate-btn ${playbackMode === 'lock' ? 'active' : ''}" data-playback="lock">鎖屏</button>
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-label">泰文語速</div>
          <div class="listen-rate-seg" id="listenRateSeg">
            ${PLAYBACK_RATES.map(rate => `
              <button class="listen-rate-btn ${state.settings.rate === rate ? 'active' : ''}" data-rate="${rate}">${rate}×</button>
            `).join('')}
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-label">重複次數</div>
          <div style="font-size:12px;font-weight:500">${rep}×</div>
        </div>
        <div class="setting-row" style="${playbackMode === 'lock' ? 'display:none' : ''}">
          <div class="setting-label">離線音檔</div>
          <div style="font-size:12px;font-weight:500" id="listenDlStatus">按播放自動下載</div>
        </div>
        <div class="setting-row" id="lockStatusRow" style="${playbackMode === 'lock' ? '' : 'display:none'}">
          <div class="setting-label">鎖屏音檔</div>
          <div style="font-size:12px;font-weight:500" id="lockListenStatus">${escapeHtml(lockStatus)}</div>
        </div>
        <div class="setting-row">
          <div class="setting-label">中文後留白<span class="recall-help" id="recallHelp" ${state.settings.recallGap === 'auto' ? '' : 'hidden'}>至少 2 秒，長句延長</span></div>
          <div class="listen-rate-seg" id="listenRecallSeg" role="group" aria-label="中文後留白">
            ${RECALL_OPTIONS.map(seconds => `
              <button class="listen-rate-btn ${state.settings.recallGap === seconds ? 'active' : ''}" aria-pressed="${state.settings.recallGap === seconds}" data-recall="${seconds}">${seconds === 'auto' ? '智慧' : seconds ? seconds + ' 秒' : '關'}</button>
            `).join('')}
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-label">跟讀間隔</div>
          <div class="listen-rate-seg" id="listenGapSeg">
            ${GAP_OPTIONS.map(gap => `
              <button class="listen-rate-btn ${String(state.settings.gap) === String(gap) ? 'active' : ''}" data-gap="${gap}">${gap === 'auto' ? '自動' : gap + 's'}</button>
            `).join('')}
          </div>
        </div>
      </div>
    </div>
  `;

  document.getElementById('lPlay').addEventListener('click', toggleListen);
  renderDlStatus();
  renderLockStatus();
  updateMainButton();
  const slider = document.getElementById('lockPosition');
  slider?.addEventListener('input', () => {
    slider.dataset.dragging = '1';
    document.getElementById('lockElapsed').textContent = clockText(slider.valueAsNumber);
  });
  slider?.addEventListener('change', () => {
    delete slider.dataset.dragging;
    seekLockTime(slider.valueAsNumber);
  });
  slider?.addEventListener('pointercancel', () => { delete slider.dataset.dragging; });
  document.getElementById('lPrev').addEventListener('click', () => {
    if (lockSeek(-1)) return;
    stopListen(); clearLockSession(); prevInList();
  });
  document.getElementById('lNext').addEventListener('click', () => {
    if (lockSeek(1)) return;
    stopListen(); clearLockSession(); nextInList();
  });
  document.getElementById('listenPlaybackSeg')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-playback]');
    if (!btn || btn.dataset.playback === playbackMode) return;
    stopListen();
    clearLockSession();
    playbackMode = btn.dataset.playback === 'lock' ? 'lock' : 'normal';
    try { localStorage.setItem(PLAYBACK_MODE_KEY, playbackMode); } catch { /* optional preference */ }
    onAdvance?.('rerender');
  });
  document.getElementById('listenRateSeg')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-rate]');
    if (!btn) return;
    state.settings.rate = Number(btn.dataset.rate);
    saveDeviceState();
    if (playbackMode === 'lock') { onAdvance?.('rerender'); return; }
    document.querySelectorAll('#listenRateSeg .listen-rate-btn').forEach(rateBtn => {
      rateBtn.classList.toggle('active', rateBtn === btn);
    });
  });
  document.getElementById('listenRecallSeg')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-recall]');
    if (!btn || btn.dataset.recall === String(state.settings.recallGap)) return;
    state.settings.recallGap = btn.dataset.recall === 'auto' ? 'auto' : Number(btn.dataset.recall);
    document.getElementById('recallHelp').hidden = state.settings.recallGap !== 'auto';
    saveDeviceState();
    if (playbackMode === 'lock') { onAdvance?.('rerender'); return; }
    e.currentTarget.querySelectorAll('[data-recall]').forEach(option => {
      option.classList.toggle('active', option === btn);
      option.setAttribute('aria-pressed', String(option === btn));
    });
  });
  document.getElementById('listenGapSeg')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-gap]');
    if (!btn) return;
    state.settings.gap = btn.dataset.gap === 'auto' ? 'auto' : Number(btn.dataset.gap);
    saveDeviceState();
    if (playbackMode === 'lock') { onAdvance?.('rerender'); return; }
    document.querySelectorAll('#listenGapSeg .listen-rate-btn').forEach(gapBtn => {
      gapBtn.classList.toggle('active', gapBtn === btn);
    });
  });

  updateMediaSessionMetadata(card);
}

export function toggleListen() {
  if (state.listen.playing) stopListen();
  else startListen();
}

export function startListen() {
  if (playbackMode === 'lock') {
    if (lockSession) startLockListen();
    else void prepareLockSession();
    return;
  }

  const version = ++runVersion;
  state.listen.playing = true;
  state.listen.repeatCount = 0;
  state.listen.phase = 'meaning';
  fillerRuns = 0;
  unlockAudioPlayback();
  if (supportsCycleAssembly()) kickLessonDownload(filteredCards());
  registerMediaSessionHandlers();
  navigator.mediaSession && (navigator.mediaSession.playbackState = 'playing');
  logListenEvent('start');
  void runListenStep(version);
  updatePlayBtn('❚❚', '暫停');
}

export function stopListen() {
  runVersion++;
  if (state.listen.playing) logListenEvent('stop');
  saveCurrentPosition();
  if (lockContext && (state.mode !== 'listen' || lockContext.lessonId !== state.currentLessonId)) {
    clearLockSession();
  }
  detachLockTimeUpdate();
  state.listen.playing = false;
  state.listen.phase = 'idle';
  cancelSpeech();
  cancelAnimationFrame(state.listen.rafId);
  clearTimeout(state.listen.timeoutId);
  clearUiTimers();
  const barT = document.getElementById('barT'); if (barT) barT.style.width = '0';
  const barR = document.getElementById('barR'); if (barR) barR.style.width = '0';
  navigator.mediaSession && (navigator.mediaSession.playbackState = 'paused');
  updateMainButton();
}

function mainButtonLabel() {
  if (state.listen.playing) return '❚❚';
  if (playbackMode === 'lock') {
    if (lockPreparing) return '…';
    if (!lockSession) return lockContext?.failed ? '重試' : '準備';
  }
  return '▶';
}

function mainButtonAria() {
  if (state.listen.playing) return '暫停';
  if (playbackMode === 'lock' && !lockSession) {
    if (lockPreparing) return '正在準備鎖屏音檔';
    return lockContext?.failed ? '重試準備鎖屏音檔' : '準備鎖屏長音檔';
  }
  return '播放';
}

function updatePlayBtn(label, aria) {
  const btn = document.getElementById('lPlay');
  if (!btn) return;
  btn.disabled = playbackMode === 'lock' && lockPreparing;
  btn.textContent = label;
  btn.setAttribute('aria-label', aria);
}

function updateMainButton() {
  updatePlayBtn(mainButtonLabel(), mainButtonAria());
}

function setLockStatus(text) {
  lockStatus = text;
  renderLockStatus();
}

function renderLockStatus() {
  const el = document.getElementById('lockListenStatus');
  if (el) el.textContent = lockStatus;
}

function isLockPlaying() {
  return playbackMode === 'lock' && !!lockSession && state.listen.playing;
}

function clearLockSession() {
  clearTimeout(lockContext?.timer);
  lockContext = null; // 換課或改設定後，舊的讀取／合成結果失效
  if (lockSession) URL.revokeObjectURL(lockSession.url);
  lockSession = null;
  lockPreparing = false;
  lockStatus = '';
  detachLockTimeUpdate();
}

function configureLock(cards, workspaceId) {
  const { repeat, gap, recallGap, rate, preferReal } = state.settings;
  const options = { repeat, gap, recallGap, rate, preferReal };
  const identity = lockIdentity(workspaceId, state.currentLessonId, cards, options);
  if (lockContext?.identity.key === identity.key && lockContext.identity.signature === identity.signature) {
    if (lockSession) state.cardIndex = findLockPosition(lockSession.entries, lockSession.resumeMs).entry.cardIndex;
    return;
  }
  if (isLockPlaying()) stopListen();
  clearLockSession();
  const progress = readProgress(identity);
  if (progress) state.cardIndex = progress.cardIndex;
  state.listen.repeatCount = 0;
  const context = { identity, options, cards, progress, lessonId: state.currentLessonId };
  lockContext = context;
  lockPreparing = true;
  lockStatus = '讀取整課音檔…';
  void readLockFile(identity).then(file => {
    if (context !== lockContext) return;
    lockPreparing = false;
    if (file) useLockFile(context, file, true);
    else if (context.lessonId === '__ALL__') setLockStatus('全部混合檔案較大，按準備開始');
    else {
      // 等使用者調完語速、留白等設定，再準備最後選定的版本。
      lockPreparing = true;
      setLockStatus('自動準備中，請保持螢幕開啟');
      context.timer = setTimeout(() => {
        if (context !== lockContext) return;
        lockPreparing = false;
        void prepareLockSession(true);
      }, 500);
    }
    updateMainButton();
  });
}

function useLockFile(context, file, stored) {
  const { progress, identity } = context;
  const entry = file.entries[progress?.cardIndex ?? state.cardIndex] || file.entries[0];
  const ms = progress?.ms;
  const resumeMs = Number.isFinite(ms) && ms >= entry.startMs &&
    ms < (file.entries[entry.cardIndex + 1]?.startMs ?? file.totalMs) ? ms : entry.startMs;
  lockSession = { ...file, identity, url: URL.createObjectURL(file.blob), resumeMs, stored, progressOk: true };
  lockUiLast = { entryIndex: -1, segKey: '' };
  showLockStorage(lockSession);
  syncLockUi(lockSession, resumeMs);
}

export function markLockFilesDeleted(keys) {
  if (!lockSession || !keys.includes(lockSession.identity.key)) return;
  lockSession.stored = false;
  showLockStorage(lockSession);
}

function showLockStorage(session) {
  setLockStatus((session.stored ? '整課已存到本機' : '音檔未儲存，僅本次可播') +
    (session.progressOk ? '' : ' · 進度未儲存'));
}

async function prepareLockSession(automatic = false) {
  const context = lockContext;
  if (lockPreparing || !context) return;
  lockPreparing = true;
  setLockStatus('準備中，請保持螢幕開啟');
  updateMainButton();
  try {
    const file = await prepareLockListenSession(context.cards, {
      ...context.options,
      automatic,
      isCancelled: () => context !== lockContext,
      onProgress: (done, total) => {
        if (context === lockContext) setLockStatus(`準備中 ${done}/${total} · 請保持螢幕開啟`);
      },
    });
    if (context !== lockContext) return;
    setLockStatus('儲存整課音檔…');
    const stored = await saveLockFile(context.identity, file);
    if (context === lockContext) useLockFile(context, file, stored);
  } catch (e) {
    if (context !== lockContext) return;
    logListenEvent(`lock-fail ${e?.message || e}`);
    context.failed = true;
    setLockStatus(`失敗：${e?.message || e}`);
  } finally {
    if (context === lockContext) {
      lockPreparing = false;
      updateMainButton();
    }
  }
}

function clockText(ms) {
  const seconds = Math.floor(ms / 1000);
  const pad = n => String(n).padStart(2, '0');
  return (seconds >= 3600 ? Math.floor(seconds / 3600) + ':' : '') +
    pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
}

function rememberPosition(session, ms, force = false) {
  if (!Number.isFinite(ms) || ms < 0) return;
  session.resumeMs = Math.min(ms, session.totalMs - 1);
  // 用播放位置判斷，包含背景抑制事件後的大幅跳動，以及整課循環回零。
  if (!force && Math.abs(session.resumeMs - session.savedMs) < 5000) return;
  const { entry } = findLockPosition(session.entries, session.resumeMs);
  session.savedMs = session.resumeMs;
  const ok = saveProgress(session.identity, entry.cardIndex, session.resumeMs);
  if (ok !== session.progressOk) {
    session.progressOk = ok;
    showLockStorage(session);
  }
}

function saveCurrentPosition() {
  if (!isLockPlaying()) return;
  const ms = getPlaybackPositionMs();
  rememberPosition(lockSession, ms > 0 ? ms : lockSession.resumeMs, true);
  const slider = document.getElementById('lockPosition');
  if (slider && !slider.dataset.dragging) {
    slider.value = lockSession.resumeMs;
    document.getElementById('lockElapsed').textContent = clockText(lockSession.resumeMs);
  }
}

async function startLockListen() {
  const session = lockSession;
  const version = ++runVersion;
  state.listen.playing = true;
  registerMediaSessionHandlers();
  if (navigator.mediaSession) navigator.mediaSession.playbackState = 'playing';
  showLockStorage(session);
  updateMainButton();
  attachLockTimeUpdate(session);
  syncLockUi(session, session.resumeMs);
  const playedMs = await playUrlWithPromise(session.url, {
    loop: true,
    startAtSec: session.resumeMs / 1000,
    onStall: ms => {
      if (version === runVersion && ms > 0) rememberPosition(session, ms, true);
    },
  });
  if (version !== runVersion || lockSession !== session) return;
  detachLockTimeUpdate();
  state.listen.playing = false;
  if (navigator.mediaSession) navigator.mediaSession.playbackState = 'paused';
  rememberPosition(session, playedMs > 0 ? 0 : session.resumeMs, true);
  if (playedMs <= 0) setLockStatus('播放中斷，按播放續播' + (session.progressOk ? '' : ' · 進度未儲存'));
  syncLockUi(session, session.resumeMs);
  updateMainButton();
}

function seekLockTime(ms) {
  if (!lockSession || (isLockPlaying() && !seekPlaybackTo(ms))) return;
  rememberPosition(lockSession, ms, true);
  syncLockUi(lockSession, lockSession.resumeMs);
}

export function lockSeek(delta) {
  if (state.mode !== 'listen' || playbackMode !== 'lock' || !lockContext) return false;
  const index = Math.max(0, Math.min(lockContext.cards.length - 1, state.cardIndex + delta));
  if (lockSession) seekLockTime(lockSession.entries[index].startMs);
  else {
    state.cardIndex = index;
    lockContext.progress = { cardIndex: index, ms: null };
    if (!saveProgress(lockContext.identity, index, null)) setLockStatus('進度未儲存');
    onAdvance?.('rerender');
  }
  return true;
}

async function runListenStep(version) {
  if (!state.listen.playing || version !== runVersion) return;
  const cards = filteredCards();
  if (!cards.length) { stopListen(); return; }
  const card = cards[state.cardIndex];

  // 主路徑：整卡循環拼成一個 ≥5 秒的音檔一次播（Chrome 才給背景播放待遇）。
  // 只在卡片開頭走這條；拼不出來（離線、TTS 失敗）就掉回逐段模式。
  if (state.listen.repeatCount === 0 && supportsCycleAssembly()) {
    let cycle = getCachedCycle(card);
    if (!cycle) {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        // 前景：可以等網路現拼
        try {
          cycle = await buildListenCycle(card);
        } catch (e) {
          logListenEvent(`cycle-build-fail ${e?.name || e?.message || e}`);
        }
        if (!state.listen.playing || version !== runVersion) return;
      } else {
        // 背景 / 鎖屏：await 網路會被系統凍住 → 播 8 秒過場空白保住媒體工作階段，
        // 同時非同步拼這張，過場播完再回來查快取。連續 5 次拼不出來才放棄。
        void buildListenCycle(card).catch(e => logListenEvent(`cycle-build-fail ${e?.name || e?.message || e}`));
        fillerRuns++;
        if (fillerRuns > 5) { logListenEvent('filler-give-up'); stopListen(); return; }
        logListenEvent(`filler ${fillerRuns}`);
        const fillerMs = await playUrlWithPromise(getSilenceUrl(8000));
        if (!state.listen.playing || version !== runVersion) return;
        if (fillerMs <= 0) await wait(2000);
        if (!state.listen.playing || version !== runVersion) return;
        void runListenStep(version);
        return;
      }
    }
    if (cycle) {
      fillerRuns = 0;
      logListenEvent(`c${state.cardIndex} cycle ${(cycle.totalMs / 1000).toFixed(1)}s`);
      void warmUpcomingCycles(cards, version); // 持續補貨後面幾張
      scheduleCycleUi(cycle.timeline);
      const playedMs = await playUrlWithPromise(cycle.url);
      clearUiTimers();
      if (!state.listen.playing || version !== runVersion) return;
      if (playedMs > 0) {
        logListenEvent(`c${state.cardIndex} done`);
        state.listen.repeatCount = 0;
        state.cardIndex = (state.cardIndex + 1) % cards.length;
        onAdvance?.('rerender');
        void runListenStep(version);
        return;
      }
      // 整卡播放失敗 → 往下掉回逐段模式播這張
    }
  }

  // Phase 1：每張卡只唸一次中文提示。
  if (state.listen.repeatCount === 0) {
    state.listen.phase = 'meaning';
    updateTeacherLabel('中文提示');
    logListenEvent(`c${state.cardIndex} meaning`);
    const zhSpriteUrl = await getZhAudioUrl(card.zh, zhLessonIdOf(card));
    const zhMs = await speakTextWithPromise({
      text: card.zh,
      voice: CHINESE_VOICE,
      lang: 'zh-TW',
      rate: 1,
      presetUrl: zhSpriteUrl,
    });
    if (!state.listen.playing || version !== runVersion) return;
    const recallMs = recallDurationMs(state.settings.recallGap, estimateTeacherMs(card));
    if (zhMs > 0 && recallMs > 0) {
      state.listen.phase = 'recall';
      updateTeacherLabel(phaseLabel('recall'));
      animateBar('barT', recallMs);
      const silentMs = await playSilenceWithPromise(recallMs);
      if (!state.listen.playing || version !== runVersion) return;
      if (silentMs <= 0) await wait(recallMs);
      if (!state.listen.playing || version !== runVersion) return;
    }
  }

  // Phase 2：老師泰文。真實播放時間會拿來算跟讀長度。
  state.listen.phase = 'teacher';
  updateTeacherLabel('老師泰文');
  logListenEvent(`c${state.cardIndex} r${state.listen.repeatCount} teacher`);
  const nextCard = cards[(state.cardIndex + 1) % cards.length];
  if (nextCard?.zh) {
    // 先備下一張的中文：sprite 命中就零網路，缺料才 prefetch Worker
    void getZhAudioUrl(nextCard.zh, zhLessonIdOf(nextCard)).then(url => {
      if (!url) prefetchSpeech(nextCard.zh, CHINESE_VOICE);
    });
  }
  const estimatedTeacherMs = estimateTeacherMs(card);
  animateBar('barT', estimatedTeacherMs);
  const playedTeacherMs = await speakWithPromise(card);
  if (!state.listen.playing || version !== runVersion) return;

  // Phase 3：跟讀空白。短字至少留 1.5 秒，長句用老師時間的 1.8 倍。
  // 播等長靜音而不是 setTimeout，背景 / 鎖屏中流程才不會被凍結。
  state.listen.phase = 'repeat';
  const teacherMs = playedTeacherMs > 0 ? playedTeacherMs : estimatedTeacherMs;
  const gapMs = state.settings.gap === 'auto'
    ? Math.max(1500, teacherMs * 1.8)
    : Number(state.settings.gap) * 1000;
  if (gapMs > 0) {
    logListenEvent(`c${state.cardIndex} r${state.listen.repeatCount} gap ${Math.round(gapMs)}`);
    animateBar('barR', gapMs);
    const silentMs = await playSilenceWithPromise(gapMs);
    if (!state.listen.playing || version !== runVersion) return;
    if (silentMs <= 0) await wait(gapMs); // 靜音播放失敗才退回計時器
    if (!state.listen.playing || version !== runVersion) return;
  }

  state.listen.repeatCount++;
  resetBars();

  if (state.listen.repeatCount < state.settings.repeat) {
    onAdvance?.('rerender');
    void runListenStep(version);
  } else {
    state.listen.repeatCount = 0;
    if (state.cardIndex + 1 < cards.length) state.cardIndex++;
    else state.cardIndex = 0;
    onAdvance?.('rerender');
    void runListenStep(version);
  }
}

function updateTeacherLabel(label) {
  const el = document.getElementById('phaseTeacherLabel');
  if (el) el.textContent = label;
}

/* ===== 整卡循環的 UI 排程（純畫面用；背景中 timer 被凍結沒關係，聲音在同一個音檔裡） ===== */

let uiTimers = [];

function clearUiTimers() {
  uiTimers.forEach(clearTimeout);
  uiTimers = [];
}

function scheduleCycleUi(timeline) {
  clearUiTimers();
  timeline.forEach(seg => {
    uiTimers.push(setTimeout(() => {
      if (!state.listen.playing) return;
      state.listen.phase = seg.phase;
      if (typeof seg.rep === 'number') state.listen.repeatCount = seg.rep;
      if (seg.phase === 'meaning' || seg.phase === 'recall') {
        updateTeacherLabel(phaseLabel(seg.phase));
        animateBar('barT', seg.durMs);
      } else if (seg.phase === 'teacher') {
        updateTeacherLabel('老師泰文');
        animateBar('barT', seg.durMs);
        const barR = document.getElementById('barR'); if (barR) barR.style.width = '0';
        updateRepeatInfo();
      } else if (seg.phase === 'repeat') {
        animateBar('barR', seg.durMs);
      }
    }, seg.startMs));
  });
}

/* ===== 鎖屏長音檔的 UI 同步：聽 audio timeupdate（媒體播放中不會被凍結），
   由播放位置反查目前卡片/段落，順便更新鎖屏媒體通知的卡片資訊。 ===== */

let lockUiAudio = null;
let lockUiHandler = null;
let lockUiLast = { entryIndex: -1, segKey: '' };

function attachLockTimeUpdate(session) {
  detachLockTimeUpdate();
  lockUiAudio = getSharedAudioElement();
  lockUiLast = { entryIndex: -1, segKey: '' };
  lockUiHandler = event => {
    if (!state.listen.playing || !lockUiAudio.readyState || lockUiAudio.seeking) return;
    rememberPosition(session, lockUiAudio.currentTime * 1000, event.type === 'seeked');
    syncLockUi(session, session.resumeMs);
  };
  lockUiAudio.addEventListener('timeupdate', lockUiHandler);
  lockUiAudio.addEventListener('seeked', lockUiHandler);
}

function detachLockTimeUpdate() {
  if (lockUiAudio && lockUiHandler) {
    lockUiAudio.removeEventListener('timeupdate', lockUiHandler);
    lockUiAudio.removeEventListener('seeked', lockUiHandler);
  }
  lockUiAudio = null;
  lockUiHandler = null;
}

function syncLockUi(session, ms) {
  const slider = document.getElementById('lockPosition');
  if (slider?.dataset.dragging) return;
  if (slider) {
    slider.value = ms;
    document.getElementById('lockElapsed').textContent = clockText(ms);
  }
  const found = findLockPosition(session.entries, ms);
  if (!found) return;
  const { entryIndex, entry, segment } = found;
  if (entryIndex !== lockUiLast.entryIndex) {
    lockUiLast.entryIndex = entryIndex;
    lockUiLast.segKey = '';
    state.cardIndex = entry.cardIndex;
    state.listen.repeatCount = 0;
    onAdvance?.('rerender'); // renderListenMode 會同步更新媒體通知 metadata
  }
  const segKey = `${segment?.phase || ''}|${segment?.rep ?? ''}`;
  if (segKey !== lockUiLast.segKey) {
    lockUiLast.segKey = segKey;
    state.listen.phase = segment?.phase || 'teacher';
    if (lockRecallEnabled()) {
      const answer = document.getElementById('listenAnswer');
      if (answer) answer.innerHTML = listenAnswerHtml(lockContext.cards[entry.cardIndex], state.listen.phase);
    }
    if (typeof segment?.rep === 'number') state.listen.repeatCount = segment.rep;
    updateTeacherLabel(phaseLabel(segment?.phase));
    updateRepeatInfo();
  }
  if (segment) {
    const percent = Math.max(0, Math.min(100, (ms - segment.startMs) * 100 / segment.durMs));
    const repeat = segment.phase === 'repeat';
    document.getElementById('barT').style.width = repeat ? '100%' : percent + '%';
    document.getElementById('barR').style.width = repeat ? percent + '%' : '0';
  }
}

function updateRepeatInfo() {
  const el = document.querySelector('.listen-info');
  if (!el) return;
  const cards = filteredCards();
  el.textContent = `第 ${state.cardIndex + 1} / ${cards.length} · 重複 ${Math.min(state.listen.repeatCount + 1, state.settings.repeat)}/${state.settings.repeat}`;
}

function animateBar(id, durationMs) {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.width = '0';
  el.style.transition = 'none';
  void el.offsetWidth;
  el.style.transition = `width ${durationMs}ms linear`;
  el.style.width = '100%';
}

function resetBars() {
  const barT = document.getElementById('barT'); if (barT) barT.style.width = '0';
  const barR = document.getElementById('barR'); if (barR) barR.style.width = '0';
}

function wait(ms) {
  return new Promise(r => { state.listen.timeoutId = setTimeout(r, ms); });
}

function prevInList() {
  const cards = filteredCards();
  if (!cards.length) return;
  state.cardIndex = (state.cardIndex - 1 + cards.length) % cards.length;
  state.listen.repeatCount = 0;
  onAdvance?.('rerender');
}

function nextInList() {
  const cards = filteredCards();
  if (!cards.length) return;
  state.cardIndex = (state.cardIndex + 1) % cards.length;
  state.listen.repeatCount = 0;
  onAdvance?.('rerender');
}

/* ===== 回前景自救：頁面被凍結時聲音鏈可能卡死，偵測到就從當下這張卡重新開始 ===== */

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  globalThis.addEventListener?.('pagehide', saveCurrentPosition);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveCurrentPosition();
    if (document.visibilityState !== 'visible' || !state.listen.playing) return;
    setTimeout(() => {
      if (!state.listen.playing) return;
      if (isPlaybackStalled()) {
        logListenEvent('resume-after-freeze');
        // 鎖屏模式：從卡住的位置續播同一條長音檔，不能走一般模式的逐卡流程
        if (playbackMode === 'lock' && lockSession) {
          const pos = getPlaybackPositionMs();
          if (pos > 0) lockSession.resumeMs = pos;
          void startLockListen();
          return;
        }
        const version = ++runVersion;
        cancelSpeech();
        state.listen.repeatCount = 0;
        onAdvance?.('rerender');
        void runListenStep(version);
      }
    }, 600);
  });
}

/* ===== Media Session（鎖屏顯示 + 控制鍵） ===== */

function registerMediaSessionHandlers() {
  if (!navigator.mediaSession) return;
  navigator.mediaSession.setActionHandler('play', () => { if (!state.listen.playing) startListen(); });
  navigator.mediaSession.setActionHandler('pause', () => { if (state.listen.playing) stopListen(); });
  navigator.mediaSession.setActionHandler('previoustrack', () => {
    if (lockSeek(-1)) return;
    stopListen(); prevInList();
  });
  navigator.mediaSession.setActionHandler('nexttrack', () => {
    if (lockSeek(1)) return;
    stopListen(); nextInList();
  });
}

function updateMediaSessionMetadata(card) {
  if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
  try {
    // 裝置可能保留上一段的通知，反射練習全程只顯示課名與卡號。
    const info = lockRecallEnabled()
      ? { title: currentLesson()?.title || '清心安神', artist: `第 ${state.cardIndex + 1} / ${lockContext.cards.length} 張`, album: '聽力練習' }
      : { title: card.thai || '清心安神', artist: card.karaoke || '', album: card.zh || '' };
    navigator.mediaSession.metadata = new MediaMetadata({
      ...info,
      artwork: [
        { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      ],
    });
  } catch (e) {}
}
