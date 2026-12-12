/* 鎖屏聽力只留在這台裝置。小斷點可同步寫入，整課 MP3 另放獨立的
   IndexedDB，避免空間不足或資料庫升級影響學習紀錄。 */
const DB_NAME = 'thai-review-lock-audio';
const STORE = 'lessons';
const FORMAT = 'mp3-v1';

export function lockIdentity(workspaceId, lessonId, cards, options = {}) {
  // 兩組 32 位元雜湊辨識教材與順序，進度不用存下整份課文。
  const text = JSON.stringify(cards.map(c => [c._lessonId, c.thai, c.zh, c.tts_prompt]));
  let a = 2166136261, b = 5381;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 16777619);
    b = Math.imul(b, 33) ^ code;
  }
  const content = `${a >>> 0}.${b >>> 0}`;
  const { rate = 1, repeat = 1, gap = 'auto', recallGap = 0 } = options;
  return {
    key: 'thai-review-lock:' + JSON.stringify([workspaceId, lessonId]),
    content,
    signature: JSON.stringify([FORMAT, content, rate, repeat, gap, recallGap]),
    count: cards.length,
  };
}

function validPosition({ count }, cardIndex, ms) {
  return Number.isInteger(cardIndex) && cardIndex >= 0 && cardIndex < count &&
    (ms === null || (Number.isFinite(ms) && ms >= 0));
}

export function saveProgress(identity, cardIndex, ms) {
  if (!validPosition(identity, cardIndex, ms)) return false;
  const { key, content, signature } = identity;
  try {
    localStorage.setItem(key, JSON.stringify({ content, signature, cardIndex, ms }));
    return true;
  } catch { return false; }
}

export function readProgress(identity) {
  try {
    const saved = JSON.parse(localStorage.getItem(identity.key));
    if (saved?.content !== identity.content || typeof saved.signature !== 'string') return null;
    const { cardIndex, ms } = saved;
    if (!validPosition(identity, cardIndex, ms)) return null;
    // 語速或間隔改變，秒數不再對齊，改從原卡開頭接續。
    return { cardIndex, ms: saved.signature === identity.signature ? ms : null };
  } catch { return null; }
}

async function withStore(mode, operation) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onblocked = () => {
      open.onsuccess = () => open.result.close();
      reject(new Error('鎖屏音檔資料庫忙碌中'));
    };
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      tx.onabort = () => reject(tx.error);
      const request = operation(tx.objectStore(STORE));
      // put 成功後仍可能因空間不足回滾，等整筆交易完成才算存好。
      tx.oncomplete = () => resolve(request.result);
    });
  } finally {
    db.close();
  }
}

function validFile(file, count) {
  if (!(file?.blob instanceof Blob) || !file.blob.size || file.blob.type !== 'audio/mpeg' ||
      !Number.isFinite(file.totalMs) || file.totalMs <= 0 || file.count !== count ||
      !Array.isArray(file.entries) || file.entries.length !== count) return false;
  let start = 0;
  for (const [index, entry] of file.entries.entries()) {
    if (entry?.cardIndex !== index || entry.startMs !== start ||
        !Number.isFinite(entry.totalMs) || entry.totalMs <= 0 ||
        !Array.isArray(entry.timeline) || !entry.timeline.length) return false;
    const end = start + entry.totalMs;
    for (const seg of entry.timeline) {
      if (!Number.isFinite(seg?.startMs) || Math.abs(seg.startMs - start) > 1 ||
          !Number.isFinite(seg.durMs) || seg.durMs < 0) return false;
      start = seg.startMs + seg.durMs;
    }
    if (Math.abs(start - end) > 1) return false;
    start = end;
  }
  return Math.abs(start - file.totalMs) <= 1;
}

export async function readLockFile(identity) {
  try {
    const record = await withStore('readonly', store => store.get(identity.key));
    if (record?.signature !== identity.signature || !validFile(record.file, identity.count)) return null;
    return record.file;
  } catch { return null; }
}

export async function saveLockFile(identity, { blob, entries, totalMs, count }) {
  const file = { blob, entries, totalMs, count };
  if (!validFile(file, identity.count)) return false;
  try {
    const record = { signature: identity.signature, file };
    await withStore('readwrite', store => store.put(record, identity.key));
    return true;
  } catch { return false; }
}
