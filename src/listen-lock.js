/* 逐批解碼、混音，再用同一個 MP3 encoder 連續編完整堂課。
   主執行緒只保留一批音訊和整堂課的時間表。 */

import {
  buildStaticAudioMap,
  computeLockTimeline,
  planLockListenSession,
} from './listen-static.js';
import {
  CHINESE_VOICE,
  fetchAudioBuffer,
  fetchWorkerTtsBlob,
  getRealAudioBuffer,
  getZhAudioBuffer,
  zhLessonIdOf,
} from './tts.js';
import { stretchAudioBuffer } from './audio-stretch.js';

let audioMapPromise = null;

async function loadStaticAudioMap() {
  if (!audioMapPromise) {
    audioMapPromise = fetch('audio-manifest.json', { cache: 'no-store' })
      .then(res => {
        if (!res.ok) throw new Error(`audio manifest HTTP ${res.status}`);
        return res.json();
      })
      .then(manifest => buildStaticAudioMap(manifest, location.href))
      .catch(error => {
        audioMapPromise = null;
        throw error;
      });
  }
  return audioMapPromise;
}

/* 每張卡依原課次找老師錄音，缺錄音時用靜態泰文 MP3。 */
async function fetchCardBuffers(item, options) {
  const lessonId = zhLessonIdOf(item.card);
  const real = options.preferReal ? await getRealAudioBuffer(item.card.thai, lessonId) : null;
  if (!real && !item.audioUrl) throw new Error(`第 ${item.index + 1} 張找不到課堂原音或 ElevenLabs 靜態音檔`);
  const thaiBuf = real || await fetchAudioBuffer(item.audioUrl);
  const zhText = (item.card?.zh || '').trim();
  let zhBuf = zhText ? await getZhAudioBuffer(zhText, lessonId) : null;
  if (zhText && !zhBuf) {
    // 自動準備只取現成素材，不因切換課程或網路故障就送出線上合成要求。
    if (options.automatic || options.isCancelled?.()) {
      throw new Error(`第 ${item.index + 1} 張缺少中文音檔，請連線後按重試`);
    }
    try {
      const zhUrl = await fetchWorkerTtsBlob(zhText, CHINESE_VOICE);
      if (zhUrl) zhBuf = await fetchAudioBuffer(zhUrl);
    } catch {} // 下方統一顯示缺音的卡號。
    if (!zhBuf) throw new Error(`第 ${item.index + 1} 張缺少中文提示音檔，請連線後重試`);
  }
  return { item, thaiBuf, zhBuf };
}

const BATCH_SIZE = 3;
const SAMPLE_RATE = 24000;
const frameAt = ms => Math.round(ms * SAMPLE_RATE / 1000);

async function renderBatch(decoded, entries, totalMs, options) {
  // 對整堂課的絕對位置取整，避免分批取整累積誤差。
  const startFrame = frameAt(totalMs);
  const batch = decoded.map(({ item, thaiBuf, zhBuf }) => {
    const timeline = computeLockTimeline(
      (zhBuf?.duration || 0) * 1000,
      thaiBuf.duration * 1000,
      options,
    );
    const startMs = totalMs;
    totalMs += timeline.totalMs;
    const entry = {
      cardIndex: item.index,
      startMs,
      totalMs: timeline.totalMs,
      timeline: timeline.segments.map(seg => ({ ...seg, startMs: startMs + seg.startMs })),
    };
    entries.push(entry);
    return { entry, zhBuf, thaiBuf: stretchAudioBuffer(thaiBuf, options.rate) };
  });

  const offline = new OfflineAudioContext(1, frameAt(totalMs) - startFrame, SAMPLE_RATE);
  for (const { entry, zhBuf, thaiBuf } of batch) {
    for (const seg of entry.timeline) {
      if (seg.phase !== 'meaning' && seg.phase !== 'teacher') continue;
      const src = offline.createBufferSource();
      src.buffer = seg.phase === 'meaning' ? zhBuf : thaiBuf;
      src.connect(offline.destination);
      src.start((frameAt(seg.startMs) - startFrame) / SAMPLE_RATE);
    }
  }
  const rendered = await offline.startRendering();
  return { totalMs, pcm: rendered.getChannelData(0).slice() };
}

function encodeBatch(worker, pcm, final) {
  return new Promise((resolve, reject) => {
    worker.onerror = event => reject(new Error(event.message || '無法啟動 MP3 編碼器'));
    worker.onmessage = ({ data }) => {
      if (data.error) reject(new Error(data.error));
      else resolve(data.blob);
    };
    worker.postMessage({ pcm, final }, [pcm.buffer]);
  });
}

export async function prepareLockListenSession(cards, options = {}) {
  function checkCancelled() {
    if (options.isCancelled?.()) throw new DOMException('已取消準備', 'AbortError');
  }
  checkCancelled();
  const audioMap = await loadStaticAudioMap();
  const plan = planLockListenSession(cards, audioMap, { startIndex: 0, limit: cards.length });
  if (options.preferReal && plan.missing.length) {
    // 尚未查過原音的卡不能因缺少合成語音而略過。
    plan.items = plan.items.concat(plan.missing).sort((a, b) => a.index - b.index);
  } else if (plan.missing.length) {
    const first = plan.missing[0];
    throw new Error(`第 ${first.index + 1} 張找不到 ElevenLabs 靜態音檔`);
  }
  const count = plan.items.length;
  if (!count) throw new Error('沒有可用的 ElevenLabs 靜態音檔');

  let worker;
  let blob;
  let totalMs = 0;
  const entries = [];
  try {
    for (let i = 0; i < count; i += BATCH_SIZE) {
      checkCancelled();
      const decoded = await Promise.all(plan.items.slice(i, i + BATCH_SIZE).map(item => fetchCardBuffers(item, options)));
      checkCancelled();
      const batch = await renderBatch(decoded, entries, totalMs, options);
      checkCancelled();
      worker ??= new Worker(new URL('./listen-encoder.js', import.meta.url));
      blob = await encodeBatch(worker, batch.pcm, entries.length === count);
      checkCancelled();
      totalMs = batch.totalMs;
      options.onProgress?.(entries.length, count);
    }
    return { blob, entries, totalMs, count };
  } finally {
    worker?.terminate();
  }
}
