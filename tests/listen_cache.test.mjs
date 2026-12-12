import assert from 'node:assert/strict';
import test from 'node:test';
import { lockIdentity, readProgress, saveProgress, readLockFile, saveLockFile } from '../src/listen-cache.js';

const cards = [{ thai: 'หนึ่ง', zh: '一' }, { thai: 'สอง', zh: '二' }];
const original = lockIdentity('a', 'lesson', cards);
const faster = lockIdentity('a', 'lesson', cards, { rate: 1.2 });
const otherLesson = lockIdentity('a', 'lesson2', cards);
const otherWorkspace = lockIdentity('b', 'lesson', cards);

function stub(t, name, value) {
  const was = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (was) Object.defineProperty(globalThis, name, was);
    else delete globalThis[name];
  });
}

test('resume is scoped by workspace and lesson, changing the mix retains the card only', t => {
  const storage = new Map();
  stub(t, 'localStorage', { setItem: storage.set.bind(storage), getItem: storage.get.bind(storage) });
  assert.equal(saveProgress(original, 1, 1234.5), true);
  assert.equal(readProgress(otherLesson), null);
  assert.equal(readProgress(otherWorkspace), null);
  for (const opt of [{ rate: 0.8 }, { repeat: 3 }, { gap: 2 }, { recallGap: 4 }]) {
    assert.deepEqual(readProgress(lockIdentity('a', 'lesson', cards, opt)), { cardIndex: 1, ms: null });
  }
  assert.deepEqual(readProgress(original), { cardIndex: 1, ms: 1234.5 });
  assert.equal(readProgress(lockIdentity('a', 'lesson', [...cards].reverse())), null);
  for (const field of ['zh', 'thai', 'tts_prompt', '_lessonId']) {
    const changed = [{ ...cards[0], [field]: 'changed' }, cards[1]];
    assert.equal(readProgress(lockIdentity('a', 'lesson', changed)), null);
  }
  assert.equal(saveProgress(original, 0, null), true);
  assert.deepEqual(readProgress(original), { cardIndex: 0, ms: null });
  assert.equal(saveProgress(original, 2, 0), false);
  assert.equal(saveProgress(original, 1, NaN), false);
  storage.set(original.key, JSON.stringify({ ...original, cardIndex: -1, ms: 50 }));
  assert.equal(readProgress(original), null);
  storage.set(original.key, '{');
  assert.equal(readProgress(original), null);
});

const file = {
  blob: new Blob(['mp3'], { type: 'audio/mpeg' }),
  entries: cards.map((_, cardIndex) => ({
    cardIndex, startMs: cardIndex * 1000, totalMs: 1000,
    timeline: [{ phase: 'teacher', startMs: cardIndex * 1000, durMs: 1000 }],
  })),
  totalMs: 2000, count: 2,
};

test('storage blocked by device policy leaves playback available without saving', async t => {
  stub(t, 'localStorage', null);
  stub(t, 'indexedDB', null);
  assert.equal(saveProgress(original, 0, 0), false);
  assert.equal(readProgress(original), null);
  assert.equal(await saveLockFile(original, file), false);
  assert.equal(await readLockFile(original), null);
});

test('a lesson keeps one committed MP3, a failed replacement leaves the previous version intact', async t => {
  const rows = new Map();
  let abort = false;
  const db = {
    close() {},
    transaction() {
      let commit;
      const tx = {
        objectStore: () => ({
          get: key => ({ result: rows.get(key) }),
          put(record, key) { commit = () => rows.set(key, record); return { result: key }; },
        }),
      };
      queueMicrotask(() => {
        if (abort) return tx.onabort();
        commit?.();
        tx.oncomplete();
      });
      return tx;
    },
  };
  stub(t, 'indexedDB', {
    open() {
      const req = { result: db };
      queueMicrotask(() => req.onsuccess());
      return req;
    },
  });
  assert.equal(await saveLockFile(original, file), true);
  assert.equal(await readLockFile(otherWorkspace), null);
  assert.equal(await readLockFile(otherLesson), null);
  assert.equal(await readLockFile(faster), null);
  abort = true;
  assert.equal(await saveLockFile(faster, file), false);
  abort = false;
  assert.deepEqual(await readLockFile(original), file);
  assert.equal(await saveLockFile(faster, file), true);
  assert.equal(rows.size, 1);
  assert.equal(await readLockFile(original), null);
  assert.deepEqual(await readLockFile(faster), file);
  rows.get(faster.key).file = { ...file, entries: file.entries.slice(1) };
  assert.equal(await readLockFile(faster), null);
  assert.equal(await saveLockFile(faster, { ...file, totalMs: 100 }), false);
});
