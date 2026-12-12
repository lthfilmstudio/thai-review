/* 泰文／中文 TTS。
   泰文主路徑：靜態 MP3 manifest → thai-tts-proxy Worker → 瀏覽器 speechSynthesis。
   中文提示繼續走 Worker → 瀏覽器 speechSynthesis。
   所有雲端音檔共用一個常駐 <audio>（gesture 解鎖一次），
   跟讀空白播真靜音 WAV 而不是 setTimeout —— 背景 / 鎖屏才不會被凍結。 */

import { state } from './state.js';
import { computeLockTimeline } from './listen-static.js';
import { buildZhLessonIndex, lookupZhSegment, sliceRange } from './zh-sprite.js';
import { buildRealLessonIndex, lookupRealSegment } from './real-audio.js';
import { stretchAudioBuffer } from './audio-stretch.js';

const WORKER_URL = 'https://thai-tts.lthfilmstudio.workers.dev/tts';
const AUDIO_MANIFEST_URL = 'audio-manifest.json';
const DEFAULT_VOICE = 'th-TH-Neural2-C';
export const CHINESE_VOICE = 'cmn-TW-Wavenet-A';

// 同一段文字 + voice 已經抓過就 reuse blob URL，省 fetch。
const audioCache = new Map();
const bakedAudioCache = new Map();

let currentPlayback = null;
let playbackGeneration = 0;
let audioManifestPromise = null;
let sharedAudio = null;
let audioUnlocked = false;
const silenceUrlCache = new Map();

function getSharedAudio() {
  if (!sharedAudio) sharedAudio = new Audio();
  return sharedAudio;
}

/* ===== 聽力鏈除錯紀錄（設定裡點 App 版本可展開） ===== */

const LISTEN_LOG_KEY = 'thai-review-listen-log';

export function logListenEvent(tag) {
  try {
    const log = JSON.parse(localStorage.getItem(LISTEN_LOG_KEY) || '[]');
    log.push(`${new Date().toTimeString().slice(0, 8)} ${tag}`);
    while (log.length > 40) log.shift();
    localStorage.setItem(LISTEN_LOG_KEY, JSON.stringify(log));
  } catch {}
}

export function getListenLog() {
  try { return JSON.parse(localStorage.getItem(LISTEN_LOG_KEY) || '[]'); } catch { return []; }
}

/* 現場合成指定長度的「跟讀空白」WAV（16-bit mono 8kHz），依 100ms 取整做 cache。
   不能是純數位靜音：Chrome 只在「有能量的聲音」播放時保持背景喚醒（audio wakelock），
   純 0 訊號會被判定沒在出聲 → 鎖屏後整頁被凍結、聲音鏈卡死。
   改埋一個 35Hz、約 -30dBFS 的極低頻訊號：能量偵測看得到、人耳與手機喇叭聽不到。 */
function silenceWavBuffer(ms) {
  const sampleRate = 8000;
  const samples = Math.max(1, Math.round(sampleRate * ms / 1000));
  const dataSize = samples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); writeStr(8, 'WAVE');
  writeStr(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeStr(36, 'data'); view.setUint32(40, dataSize, true);
  const amp = 1000; // ≈ -30dBFS
  const step = 2 * Math.PI * 35 / sampleRate;
  for (let i = 0; i < samples; i++) {
    view.setInt16(44 + i * 2, Math.round(Math.sin(i * step) * amp), true);
  }
  return buf;
}

export function getSilenceUrl(ms) {
  const key = Math.max(100, Math.round(ms / 100) * 100);
  if (!silenceUrlCache.has(key)) {
    const blob = new Blob([silenceWavBuffer(key)], { type: 'audio/wav' });
    silenceUrlCache.set(key, URL.createObjectURL(blob));
  }
  return silenceUrlCache.get(key);
}

/* 在使用者手勢裡先播一小段靜音，之後背景中換音源續播才不會被擋。 */
export function unlockAudioPlayback() {
  if (audioUnlocked) return;
  const audio = getSharedAudio();
  try {
    audio.src = getSilenceUrl(100);
    audio.play().then(() => { audioUnlocked = true; }).catch(() => {});
  } catch {}
}

function normalizeThaiAudioText(text) {
  return String(text || '').trim().replace(/\s+/g, '');
}

function pickVoice() {
  return state.settings?.voice || DEFAULT_VOICE;
}

function pickVoiceProvider() {
  return state.settings?.voiceProvider === 'gcp' ? 'gcp' : 'elevenlabs';
}

function pickRate() {
  return state.settings?.rate || 1;
}

function isThaiLang(lang) {
  return String(lang || '').toLowerCase().startsWith('th');
}

function absoluteAudioUrl(path) {
  try {
    return new URL(path, globalThis.location?.href || document.baseURI).href;
  } catch {
    return path;
  }
}

function buildAudioMap(manifest) {
  const map = new Map();
  const items = manifest?.items || manifest?.entries || manifest?.audio;
  const entries = Array.isArray(items) ? items : Object.values(items || {});
  entries.forEach(entry => {
    if (!entry || typeof entry !== 'object') return;
    const path = String(entry.path || entry.url || '').trim();
    if (!path) return;
    const url = absoluteAudioUrl(path);
    const promptText = String(entry.tts_prompt || entry.ttsPrompt || '').trim();
    const texts = (
      promptText
        ? [promptText]
        : [entry.text, entry.thai]
    ).map(value => String(value || '').trim()).filter(Boolean);
    texts.forEach(text => {
      map.set(text, url);
      const normalized = normalizeThaiAudioText(text);
      if (normalized && !map.has(normalized)) map.set(normalized, url);
    });
  });
  return map;
}

async function loadAudioManifest() {
  if (!audioManifestPromise) {
    audioManifestPromise = fetch(AUDIO_MANIFEST_URL)
      .then(res => (res.ok ? res.json() : null))
      .then(buildAudioMap)
      .catch(() => new Map());
  }
  return audioManifestPromise;
}

async function findBakedAudioUrl(text, lang) {
  const trimmed = (text || '').trim();
  if (!trimmed || !isThaiLang(lang)) return null;
  if (bakedAudioCache.has(trimmed)) return bakedAudioCache.get(trimmed);

  const manifest = await loadAudioManifest();
  const url = manifest.get(trimmed) || manifest.get(normalizeThaiAudioText(trimmed)) || null;
  bakedAudioCache.set(trimmed, url);
  return url;
}

/* tts_prompt 開頭的 [curious, conversational] 是給 ElevenLabs 的語氣標籤，
   Google Worker／瀏覽器語音會照字念出來，退回這兩條路之前要拿掉。 */
export function stripAudioTags(text) {
  return String(text || '').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
}

export async function fetchWorkerTtsBlob(text, voice) {
  const trimmed = stripAudioTags(text);
  if (!trimmed) return null;

  const cacheKey = `${voice}|${trimmed}`;
  if (audioCache.has(cacheKey)) return audioCache.get(cacheKey);

  try {
    const res = await fetch(WORKER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: trimmed, voice }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.audio) return null;

    const bin = atob(data.audio);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'audio/mp3' });
    const url = URL.createObjectURL(blob);
    audioCache.set(cacheKey, url);
    return url;
  } catch {
    return null;
  }
}

/* ===== 中文合輯（zh sprite） =====
   每堂課一個預烤中文合輯 MP3 + 時間表（scripts/gen-zh-audio.py 產出，
   與 Worker 同 voice 參數），整檔 decode 後按 sample offset 切片，
   取代逐卡 Worker 中文 TTS。任何一步缺料回 null，呼叫端 fallback 回 Worker。 */

const ZH_MANIFEST_URL = 'zh-manifest.json';
let zhManifestPromise = null;
const zhTimingCache = new Map(); // lessonId → Promise<timing|null>
const zhShardCache = new Map();  // part URL → Promise<AudioBuffer|null>（LRU 上限 2，~46MB）
const zhUrlCache = new Map();    // lessonId|zhText → blob URL
let zhSliceCtx = null;

function getZhSliceCtx() {
  // 24kHz 專用 decode context：記憶體減半，且與循環拼接的 24000 同 rate 零重採樣。
  if (!zhSliceCtx) zhSliceCtx = new OfflineAudioContext(1, 1, 24000);
  return zhSliceCtx;
}

function loadZhManifest() {
  if (!zhManifestPromise) {
    zhManifestPromise = fetch(ZH_MANIFEST_URL)
      .then(res => (res.ok ? res.json() : null))
      .then(buildZhLessonIndex)
      .catch(() => new Map());
  }
  return zhManifestPromise;
}

function loadZhTiming(lessonId) {
  if (!zhTimingCache.has(lessonId)) {
    zhTimingCache.set(lessonId, loadZhManifest().then(index => {
      const entry = index.get(lessonId);
      if (!entry?.timing) return null;
      return fetch(entry.timing).then(res => (res.ok ? res.json() : null)).catch(() => null);
    }));
  }
  return zhTimingCache.get(lessonId);
}

function loadZhShard(url) {
  if (zhShardCache.has(url)) {
    const hit = zhShardCache.get(url);
    zhShardCache.delete(url);
    zhShardCache.set(url, hit); // LRU：重新插入刷新新鮮度
    return hit;
  }
  const promise = fetch(url)
    .then(res => {
      if (!res.ok) throw new Error(`zh shard ${res.status}`);
      return res.arrayBuffer();
    })
    .then(bytes => getZhSliceCtx().decodeAudioData(bytes))
    .catch(() => null);
  zhShardCache.set(url, promise);
  while (zhShardCache.size > 2) {
    zhShardCache.delete(zhShardCache.keys().next().value);
  }
  return promise;
}

/* 虛擬課（__ALL__ / __FAV__ / __SEARCH__）的卡帶 _lessonId，真課 fallback 到目前課程。 */
export function zhLessonIdOf(card) {
  return card?._lessonId || state.currentLessonId || null;
}

export async function getZhAudioBuffer(zhText, lessonId) {
  const trimmed = (zhText || '').trim();
  if (!trimmed || !lessonId || typeof OfflineAudioContext === 'undefined') return null;
  try {
    const timing = await loadZhTiming(lessonId);
    const seg = lookupZhSegment(timing, trimmed);
    if (!seg) return null;
    const fileUrl = timing.files?.[seg.fileIdx];
    if (!fileUrl) return null;
    const shard = await loadZhShard(fileUrl);
    if (!shard) return null;
    const { offset, length } = sliceRange(seg.startMs, seg.durMs, shard.sampleRate, shard.length);
    if (!length) return null;
    const out = getZhSliceCtx().createBuffer(1, length, shard.sampleRate);
    out.copyToChannel(shard.getChannelData(0).subarray(offset, offset + length), 0);
    return out;
  } catch {
    return null;
  }
}

/* 切片再包成 WAV blob URL，給逐段播放模式的共用 <audio> 用。 */
export async function getZhAudioUrl(zhText, lessonId) {
  const key = `${lessonId}|${(zhText || '').trim()}`;
  if (zhUrlCache.has(key)) return zhUrlCache.get(key);
  const buf = await getZhAudioBuffer(zhText, lessonId);
  const url = buf ? URL.createObjectURL(encodeWav(buf)) : null;
  if (url) zhUrlCache.set(key, url);
  return url;
}

/* ===== 課堂真人語音（real audio sprite） =====
   試點：scripts/build-real-audio.py 從老師課堂錄音切出的真人語音合輯，
   卡片背面「聽真人」按鈕優先用這個，查無資料才 fallback YouGlish（card.js）。
   刻意獨立於 zh sprite 的 cache／manifest，欄位語意不同（key 是 thai 原文）。
   目前只有試點課次有資料，其餘課次的 manifest 查不到 lessonId 就是正常狀況。 */

const REAL_MANIFEST_URL = 'real-manifest.json';
let realManifestPromise = null;
const realTimingCache = new Map();       // lessonId → Promise<timing|null>
const realShardCache = new Map();        // part URL → Promise<AudioBuffer|null>（LRU 2）
const realUrlCache = new Map();          // lessonId|thai → blob URL
const realKnownThaiCache = new Map();    // lessonId → Set<thai>（已解析完成的課次，給 UI 同步查有沒有音檔）

function loadRealManifest() {
  if (!realManifestPromise) {
    realManifestPromise = fetch(REAL_MANIFEST_URL)
      .then(res => (res.ok ? res.json() : null))
      .then(buildRealLessonIndex)
      .catch(() => new Map());
  }
  return realManifestPromise;
}

function loadRealTiming(lessonId) {
  if (!realTimingCache.has(lessonId)) {
    realTimingCache.set(lessonId, loadRealManifest().then(index => {
      const entry = index.get(lessonId);
      if (!entry?.timing) return null;
      return fetch(entry.timing).then(res => (res.ok ? res.json() : null)).catch(() => null);
    }));
  }
  return realTimingCache.get(lessonId);
}

function loadRealShard(url) {
  if (realShardCache.has(url)) {
    const hit = realShardCache.get(url);
    realShardCache.delete(url);
    realShardCache.set(url, hit);
    return hit;
  }
  const promise = fetch(url)
    .then(res => {
      if (!res.ok) throw new Error(`real-audio shard ${res.status}`);
      return res.arrayBuffer();
    })
    .then(bytes => getZhSliceCtx().decodeAudioData(bytes))
    .catch(() => null);
  realShardCache.set(url, promise);
  while (realShardCache.size > 2) {
    realShardCache.delete(realShardCache.keys().next().value);
  }
  return promise;
}

/* manifest 上「所有」有真人音檔的課次索引一次抓完（不 await），抓到之後叫
   onReady() 讓呼叫端（app.js 的 rerender）重畫，UI 才會補上原本因為還沒查到
   而沒顯示的按鈕。

   不能只抓目前選中的課：虛擬課次（__ALL__ / __TODAY__ / __FAV__ / __SEARCH__）
   的卡片帶的是自己原本那堂課的 _lessonId（state.js 的 currentLesson()），而
   card.js 是拿 zhLessonIdOf(card) 去查，只預載 state.currentLessonId 會讓混合
   模式下每一張卡都查不到、按鈕整批消失。timing JSON 全部加起來才幾十 KB，音檔
   要點下去才抓，所以全抓的代價很小。

   已經抓過就直接跳過，重複呼叫零成本。 */
let realPreloadPromise = null;
export function preloadRealAudioAvailability(onReady) {
  if (realPreloadPromise) return;
  realPreloadPromise = loadRealManifest().then(index => {
    const lessonIds = [...index.keys()].filter(id => !realKnownThaiCache.has(id));
    if (!lessonIds.length) return;
    return Promise.all(lessonIds.map(lessonId => loadRealTiming(lessonId).then(timing => {
      realKnownThaiCache.set(lessonId, new Set(Object.keys(timing?.items || {})));
    }))).then(() => { onReady?.(); });
  }).catch(() => {});
}

/* 同步查詢，給 card.js render 用；還沒 preload 過的課次一律當作沒有（false），
   等 preloadRealAudioAvailability 解析完、rerender 一次自然補上。 */
export function hasRealAudio(thaiText, lessonId) {
  return !!realKnownThaiCache.get(lessonId)?.has(String(thaiText || '').trim());
}

export async function getRealAudioBuffer(thaiText, lessonId) {
  const trimmed = (thaiText || '').trim();
  if (!trimmed || !lessonId || typeof OfflineAudioContext === 'undefined') return null;
  try {
    const timing = await loadRealTiming(lessonId);
    const seg = lookupRealSegment(timing, trimmed);
    if (!seg) return null;
    const fileUrl = timing.files?.[seg.fileIdx];
    if (!fileUrl) return null;
    const shard = await loadRealShard(fileUrl);
    if (!shard) return null;
    const { offset, length } = sliceRange(seg.startMs, seg.durMs, shard.sampleRate, shard.length);
    if (!length) return null;
    const out = getZhSliceCtx().createBuffer(1, length, shard.sampleRate);
    out.copyToChannel(shard.getChannelData(0).subarray(offset, offset + length), 0);
    return out;
  } catch {
    return null;
  }
}

export async function getRealAudioUrl(thaiText, lessonId) {
  const key = `${lessonId}|${(thaiText || '').trim()}`;
  if (realUrlCache.has(key)) return realUrlCache.get(key);
  const buf = await getRealAudioBuffer(thaiText, lessonId);
  const url = buf ? URL.createObjectURL(encodeWav(buf)) : null;
  if (url) realUrlCache.set(key, url);
  return url;
}

function pickBrowserVoice(lang) {
  if (!('speechSynthesis' in window)) return null;
  const wanted = lang.toLowerCase();
  const base = wanted.split('-')[0];
  const voices = window.speechSynthesis.getVoices();
  return voices.find(v => v.lang?.toLowerCase() === wanted)
    || voices.find(v => v.lang?.toLowerCase().startsWith(base))
    || null;
}

function clearPlaybackHandlers(audio) {
  audio.loop = false;
  audio.onended = null;
  audio.onerror = null;
  audio.onpause = null;
  audio.onloadedmetadata = null;
}

// 非同步原音 lookup 用同一代號，鍵盤、按鈕與停止操作都能使舊請求失效。
export function isCurrentPlaybackGeneration(generation) {
  return generation === playbackGeneration;
}

export function cancelSpeech() {
  playbackGeneration++;
  const playback = currentPlayback;
  currentPlayback = null;
  if (playback?.audio) {
    clearPlaybackHandlers(playback.audio);
    try { playback.audio.pause(); } catch {}
  }
  try { window.speechSynthesis?.cancel(); } catch {}
  playback?.resolve?.(0);
  return playbackGeneration;
}

export function speakTextWithPromise({ text, voice, lang, rate = 1, preferBaked = true, presetUrl = null, allowWorker = true, realCard = null }) {
  cancelSpeech();
  const generation = playbackGeneration;

  return new Promise(resolve => {
    let settled = false;
    let watchdog;
    const isActive = () => !settled && generation === playbackGeneration;
    const finish = durationMs => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (currentPlayback?.generation === generation) currentPlayback = null;
      resolve(durationMs);
    };
    // 下載尚未完成時也必須能取消、結束等待中的 Promise。
    currentPlayback = { generation, resolve: finish };

    const trimmed = (text || '').trim();
    if (!trimmed) { finish(0); return; }

    const fallback = () => {
      if (!isActive()) { finish(0); return; }
      // 背景中 speechSynthesis 不會出聲、也常不回 onend，直接跳過避免聲音鏈卡死。
      if (typeof document !== 'undefined' && document.hidden) { finish(0); return; }
      if (!('speechSynthesis' in window) || !window.SpeechSynthesisUtterance) {
        finish(0);
        return;
      }

      const utterance = new SpeechSynthesisUtterance(stripAudioTags(trimmed));
      utterance.lang = lang;
      utterance.rate = rate;
      const browserVoice = pickBrowserVoice(lang);
      if (browserVoice) utterance.voice = browserVoice;

      // speechSynthesis 偶爾一個事件都不回，保險絲逾時直接放行。
      watchdog = setTimeout(() => {
        if (!isActive()) return;
        window.speechSynthesis.cancel();
        finish(0);
      }, Math.max(4000, trimmed.length * 300));
      let startedAt = Date.now();
      utterance.onstart = () => { startedAt = Date.now(); };
      utterance.onend = () => { clearTimeout(watchdog); finish(Date.now() - startedAt); };
      utterance.onerror = () => { clearTimeout(watchdog); finish(0); };
      currentPlayback = { generation, utterance, resolve: finish };
      window.speechSynthesis.speak(utterance);
    };

    const playAudio = (url, onError) => {
      if (!isActive()) { finish(0); return; }
      if (!url) { onError(); return; }

      const audio = getSharedAudio();
      clearPlaybackHandlers(audio);
      audio.src = url;
      // 換 src 會把 playbackRate 重設成 defaultPlaybackRate，兩個都要設。
      audio.defaultPlaybackRate = rate;
      audio.playbackRate = rate;
      let startedAt = Date.now();
      let failed = false;
      const fail = tag => {
        // 一次播放可能同時回 error 事件及 play() rejection，只切換一次。
        if (failed || !isActive()) return;
        failed = true;
        clearPlaybackHandlers(audio);
        try { audio.pause(); } catch {}
        logListenEvent(tag);
        onError();
      };
      currentPlayback = { generation, audio, resolve: finish };
      audio.onended = () => {
        if (failed || !isActive()) return;
        const durationMs = Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration * 1000 / rate
          : Date.now() - startedAt;
        finish(durationMs);
      };
      audio.onerror = () => fail('media-error');
      startedAt = Date.now();
      audio.play().catch(err => fail(`play-fail ${err?.name || err}`));
    };

    const playWorkerAudio = () => {
      if (!isActive()) { finish(0); return; }
      fetchWorkerTtsBlob(trimmed, voice).then(url => {
        playAudio(url, fallback);
      });
    };

    const playDefault = () => {
      if (!isActive()) return;
      const baked = presetUrl
        ? Promise.resolve(presetUrl)
        : (preferBaked ? findBakedAudioUrl(trimmed, lang) : Promise.resolve(null));
      baked.then(url => playAudio(url, allowWorker ? playWorkerAudio : fallback));
    };
    // 在同一個播放世代內查找原音，換卡後不再啟動舊卡的備援語音。
    if (realCard) {
      getRealAudioUrl(realCard.thai, zhLessonIdOf(realCard))
        .then(url => playAudio(url, playDefault), playDefault);
    } else playDefault();
  });
}

/* 跟讀空白：播一段等長靜音，讓 audio session 一直活著。回傳實際靜音毫秒數，失敗回 0。 */
export function playSilenceWithPromise(ms) {
  cancelSpeech();
  const generation = playbackGeneration;

  return new Promise(resolve => {
    let settled = false;
    const finish = playedMs => {
      if (settled) return;
      settled = true;
      if (currentPlayback?.generation === generation) currentPlayback = null;
      resolve(playedMs);
    };

    if (!(ms > 0)) { finish(0); return; }

    const audio = getSharedAudio();
    clearPlaybackHandlers(audio);
    try {
      audio.src = getSilenceUrl(ms);
    } catch {
      finish(0);
      return;
    }
    audio.defaultPlaybackRate = 1;
    audio.playbackRate = 1;
    currentPlayback = { generation, audio, resolve: finish };
    audio.onended = () => finish(ms);
    audio.onerror = () => { logListenEvent('gap-media-error'); finish(0); };
    audio.play().catch(err => { logListenEvent(`gap-play-fail ${err?.name || err}`); finish(0); });
  });
}

/* 提前抓語音進 cache（換卡瞬間不用等網路，背景中更穩）。 */
export function prefetchSpeech(text, voice) {
  const trimmed = (text || '').trim();
  if (trimmed) void fetchWorkerTtsBlob(trimmed, voice);
}

/* ===== 整卡循環組裝（背景播放的關鍵） =====
   Chrome Android 只對「長度 ≥ 5 秒」的媒體請求完整 audio focus 與媒體通知
   （web.dev/articles/media-session）；逐段播 2-3 秒短音會被當音效，
   鎖屏後整頁被凍結。所以把「中文 + (泰文 + 跟讀空白) × N」離線拼成
   一個十幾秒的 WAV 一次播，Chrome 才會給 podcast 等級的背景播放待遇。 */

const cycleCache = new Map(); // key → { url, totalMs, timeline }
let decodeCtx = null;

export function supportsCycleAssembly() {
  return typeof OfflineAudioContext !== 'undefined';
}

function getDecodeCtx() {
  if (!decodeCtx) {
    const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
    decodeCtx = new Ctx();
  }
  return decodeCtx;
}

export async function fetchAudioBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`audio fetch ${res.status}`);
  const bytes = await res.arrayBuffer();
  return await getDecodeCtx().decodeAudioData(bytes);
}

async function resolveThaiAudioUrl(card) {
  const usePrompt = pickVoiceProvider() === 'elevenlabs' && !card?._edited && card?.tts_prompt;
  const text = ((usePrompt ? card.tts_prompt : card?.thai) || '').trim();
  if (!text) throw new Error('no-thai-text');
  if (pickVoiceProvider() === 'elevenlabs') {
    const baked = await findBakedAudioUrl(text, 'th-TH');
    if (baked) return baked;
  }
  const url = await fetchWorkerTtsBlob(text, pickVoice());
  if (!url) throw new Error('no-thai-tts');
  return url;
}

/* 純函式：算整卡時間軸。teacherMs 是原速長度，rate 只套在老師泰文上。 */
export function computeCycleTimeline(zhMs, teacherMs, options) {
  const { segments, ...timing } = computeLockTimeline(zhMs, teacherMs, options);
  return { timeline: segments, ...timing };
}

export function encodeWav(buffer) {
  const data = buffer.getChannelData(0);
  const dataSize = data.length * 2;
  const out = new ArrayBuffer(44 + dataSize);
  const view = new DataView(out);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); writeStr(8, 'WAVE');
  writeStr(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, buffer.sampleRate, true); view.setUint32(28, buffer.sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeStr(36, 'data'); view.setUint32(40, dataSize, true);
  for (let i = 0; i < data.length; i++) {
    const s = Math.max(-1, Math.min(1, data[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 32768 : s * 32767, true);
  }
  return new Blob([out], { type: 'audio/wav' });
}

const cycleBuilds = new Map(); // key → in-flight Promise（去重併發拼裝）

function cycleKey(card) {
  return [
    card?.thai, card?.tts_prompt || '', card?.zh || '',
    pickVoiceProvider(), pickVoice(), pickRate(),
    state.settings?.gap ?? 'auto', state.settings?.repeat || 1,
    state.settings?.recallGap ?? 0,
    state.settings?.preferReal ? zhLessonIdOf(card) : '',
  ].join('|');
}

/* 只查快取，不碰網路——背景換卡時用這個，不能 await 網路。 */
export function getCachedCycle(card) {
  return cycleCache.get(cycleKey(card)) || null;
}

export function buildListenCycle(card) {
  const key = cycleKey(card);
  if (cycleCache.has(key)) return Promise.resolve(cycleCache.get(key));
  if (cycleBuilds.has(key)) return cycleBuilds.get(key);
  const build = buildListenCycleUncached(card, key).finally(() => cycleBuilds.delete(key));
  cycleBuilds.set(key, build);
  return build;
}

async function buildListenCycleUncached(card, key) {
  const rate = pickRate();
  const repeat = state.settings?.repeat || 1;
  const gap = state.settings?.gap ?? 'auto';
  const recallGap = state.settings?.recallGap ?? 0;

  const lessonId = zhLessonIdOf(card);
  const real = state.settings?.preferReal ? await getRealAudioBuffer(card.thai, lessonId) : null;
  const thaiBuf = real || await fetchAudioBuffer(await resolveThaiAudioUrl(card));
  const zhText = (card?.zh || '').trim();
  let zhBuf = zhText ? await getZhAudioBuffer(zhText, lessonId) : null;
  if (zhText && !zhBuf) {
    // sprite 缺料（新卡還沒重烤）→ 照舊 Worker；中文抓不到就略過，不擋整卡
    const zhUrl = await fetchWorkerTtsBlob(zhText, CHINESE_VOICE);
    if (zhUrl) zhBuf = await fetchAudioBuffer(zhUrl).catch(() => null);
  }
  // 音高保留變速：只套泰文老師語音，中文 zhBuf 完全不動。
  // rate===1 時直接沿用原始 buffer，整個 stretch 流程直接跳過（零額外成本）。
  const thaiPlayBuf = rate === 1 ? thaiBuf : stretchAudioBuffer(thaiBuf, rate);

  const { timeline, totalMs } = computeCycleTimeline(
    (zhBuf?.duration || 0) * 1000,
    thaiBuf.duration * 1000,
    { rate, gap, repeat, recallGap },
  );
  const sampleRate = 24000; // 語音夠用，20 張快取省記憶體
  const ctx = new OfflineAudioContext(1, Math.ceil(totalMs / 1000 * sampleRate), sampleRate);
  timeline.forEach(seg => {
    if (seg.phase !== 'meaning' && seg.phase !== 'teacher') return;
    const src = ctx.createBufferSource();
    src.buffer = seg.phase === 'meaning' ? zhBuf : thaiPlayBuf;
    src.connect(ctx.destination);
    src.start(seg.startMs / 1000);
  });
  // 全程墊一條 40Hz / -26dBFS 低頻底線：跟讀空白太長（>5 秒純靜音）時
  // Chrome 會判定媒體「沒在出聲」而收回媒體身分、暫停播放（實測 c161 33.6s 卡死點）。
  // 40Hz 手機喇叭與耳機都放不出來，人耳聽不到。
  const keepAlive = ctx.createOscillator();
  keepAlive.frequency.value = 40;
  const keepAliveGain = ctx.createGain();
  keepAliveGain.gain.value = 0.05;
  keepAlive.connect(keepAliveGain).connect(ctx.destination);
  keepAlive.start(0);
  const rendered = await ctx.startRendering();
  const cycle = { url: URL.createObjectURL(encodeWav(rendered)), totalMs, timeline };
  cycleCache.set(key, cycle);
  while (cycleCache.size > 24) {
    const oldest = cycleCache.keys().next().value;
    try { URL.revokeObjectURL(cycleCache.get(oldest).url); } catch {}
    cycleCache.delete(oldest);
  }
  return cycle;
}

/* ===== 整堂課音檔下載（背景播放的糧倉） =====
   把整堂課每張卡的泰文（baked MP3 → SW cache）與中文（worker → 記憶體 blob）
   先抓下來，之後拼卡完全不碰網路，鎖屏中補拼才不會餓死。 */

const preparedCards = new Set();

async function prepareCardAudio(card) {
  const lessonId = zhLessonIdOf(card);
  const preferReal = state.settings?.preferReal;
  const key = [card?.thai, card?.tts_prompt || '', card?.zh || '', pickVoiceProvider(), pickVoice(), lessonId, preferReal].join('|');
  if (preparedCards.has(key)) return;
  const real = preferReal ? await getRealAudioBuffer(card.thai, lessonId) : null;
  const thaiUrl = real ? null : await resolveThaiAudioUrl(card);
  if (thaiUrl && !String(thaiUrl).startsWith('blob:')) {
    const res = await fetch(thaiUrl); // 暖 SW runtime cache
    if (!res.ok) throw new Error(`thai ${res.status}`);
    await res.arrayBuffer();
  }
  const zhText = (card?.zh || '').trim();
  if (zhText) {
    // sprite 命中＝順便暖 timing + shard 的 SW cache；缺料才逐卡打 Worker
    const zhBuf = await getZhAudioBuffer(zhText, lessonId);
    if (!zhBuf) await fetchWorkerTtsBlob(zhText, CHINESE_VOICE);
  }
  preparedCards.add(key);
}

/* 下載整堂課的來源音檔，onProgress(done, total, failed) 回報進度。 */
export async function downloadLessonAudio(cards, onProgress) {
  const list = (cards || []).filter(c => c?.thai);
  let done = 0;
  let failed = 0;
  const CONCURRENCY = 3;
  for (let i = 0; i < list.length; i += CONCURRENCY) {
    await Promise.all(list.slice(i, i + CONCURRENCY).map(async card => {
      try { await prepareCardAudio(card); } catch { failed++; }
      done++;
      onProgress?.(done, list.length, failed);
    }));
  }
  return { done, total: list.length, failed };
}

/* 播一整個組裝好的循環（rate 已內嵌，播放器固定 1×）。回傳實際播放毫秒數。
   startAtSec：從指定位置續播（鎖屏長音檔用）。
   onStall(ms)：整課播放被系統中斷時回報斷點，交由使用者按播放續播。 */
export function playUrlWithPromise(url, { startAtSec = 0, onStall, loop = false } = {}) {
  cancelSpeech();
  const generation = playbackGeneration;

  return new Promise(resolve => {
    let settled = false;
    const finish = ms => {
      if (settled) return;
      settled = true;
      if (currentPlayback?.generation === generation) currentPlayback = null;
      resolve(ms);
    };

    const audio = getSharedAudio();
    clearPlaybackHandlers(audio);
    audio.src = url;
    audio.loop = loop;
    audio.defaultPlaybackRate = 1;
    audio.playbackRate = 1;
    let startedAt = Date.now();
    let resumeTries = 0;
    currentPlayback = { generation, audio, resolve: finish };
    audio.onended = () => finish(Date.now() - startedAt);
    const interrupt = () => {
      if (settled || generation !== playbackGeneration) return;
      onStall?.(audio.currentTime * 1000);
      finish(0);
    };
    audio.onerror = () => { logListenEvent('cycle-media-error'); interrupt(); };
    // 播到一半被系統暫停（沒 ended 就 pause）→ 自救續播，最多 3 次
    audio.onpause = () => {
      if (settled || audio.ended || !audio.paused || generation !== playbackGeneration) return;
      logListenEvent(`cycle-paused @${Math.round(audio.currentTime)}s`);
      if (loop) return interrupt();
      if (resumeTries >= 3) {
        logListenEvent('cycle-resume-give-up');
        onStall?.(audio.currentTime * 1000);
        finish(0);
        return;
      }
      resumeTries++;
      audio.play()
        .then(() => logListenEvent('cycle-resumed'))
        .catch(err => logListenEvent(`cycle-resume-fail ${err?.name || err}`));
    };
    const begin = () => {
      if (settled || generation !== playbackGeneration) return;
      audio.onloadedmetadata = null; // 共用 audio，不留 handler 給下一次播放
      startedAt = Date.now();
      audio.play().catch(err => { logListenEvent(`cycle-play-fail ${err?.name || err}`); finish(0); });
    };
    if (startAtSec > 0) {
      // 等 loadedmetadata 設起點才不會被 load 重設回 0
      audio.onloadedmetadata = () => {
        if (settled || generation !== playbackGeneration) return;
        try { audio.currentTime = startAtSec; } catch { finish(0); return; }
        begin();
      };
      audio.load();
    } else {
      audio.onloadedmetadata = null;
      begin();
    }
  });
}

/* 目前共用 audio 的播放位置（毫秒）；沒有進行中的播放回 -1。 */
export function getPlaybackPositionMs() {
  const audio = currentPlayback?.audio;
  if (!audio || !audio.src) return -1;
  return audio.currentTime * 1000;
}

/* 在目前播放的音檔內跳到指定位置（鎖屏長音檔跳卡用）。 */
export function seekPlaybackTo(ms) {
  const audio = currentPlayback?.audio;
  if (!audio) return false;
  try { audio.currentTime = Math.max(0, ms / 1000); return true; } catch { return false; }
}

/* 給 listen.js 掛 timeupdate listener 用。 */
export function getSharedAudioElement() {
  return getSharedAudio();
}

/* 頁面被凍結後回前景時，用這個判斷聲音鏈是不是卡死了。 */
export function isPlaybackStalled() {
  return !!(currentPlayback?.audio && currentPlayback.audio.paused);
}

/* 非阻塞播放（按鈕點擊用）。 */
export function speakCard(card) {
  void speakWithPromise(card);
}

/* Promise 版本（被動聽力用），回傳實際播放毫秒數。 */
export function speakWithPromise(card) {
  const usePrompt = pickVoiceProvider() === 'elevenlabs' && !card?._edited && card?.tts_prompt;
  return speakTextWithPromise({
    text: usePrompt ? card.tts_prompt : card?.thai,
    voice: pickVoice(),
    lang: 'th-TH',
    rate: pickRate(),
    preferBaked: pickVoiceProvider() === 'elevenlabs',
    realCard: state.settings?.preferReal ? card : null,
  });
}

/* 估計播放長度只供進度條與無法取得 duration 時 fallback。 */
export function estimateTeacherMs(card) {
  const len = (card?.thai || '').length;
  const baseMs = Math.min(Math.max(len * 120, 800), 5000);
  return baseMs / pickRate();
}

export function warmupVoices() {
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.getVoices();
  window.speechSynthesis.addEventListener?.('voiceschanged', () => {
    window.speechSynthesis.getVoices();
  });
}
