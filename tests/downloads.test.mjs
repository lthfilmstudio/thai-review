import assert from 'node:assert/strict';
import test from 'node:test';
import { lockIdentity, listLockFiles, deleteLockFiles, saveProgress, readProgress } from '../src/listen-cache.js';
import { versionLabel, renderDownloads } from '../src/downloads.js';

const cards = [{ thai: 'หนึ่ง', zh: '一' }];
const first = lockIdentity('a', 'one', cards);
const second = lockIdentity('a', 'two', cards, { preferReal: true, recallGap: 'auto' });
const other = lockIdentity('aa', 'one', cards);

function stub(t, name, value) {
  const was = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (was) Object.defineProperty(globalThis, name, was);
    else delete globalThis[name];
  });
}

function database(t) {
  const rows = new Map([first, second, other].map(({ key, signature }) =>
    [key, { signature, file: { blob: new Blob(['audio']), count: 1 } }]));
  const db = {
    close() {},
    transaction(store, mode) {
      const tx = {
        objectStore: () => ({
          openCursor([min, max]) {
            const keys = [...rows.keys()].filter(key => key >= min && key <= max);
            const req = {};
            function next() {
              const key = keys.shift();
              req.result = key ? {
                key, value: rows.get(key),
                delete() { assert.equal(mode, 'readwrite'); rows.delete(key); },
                continue() { queueMicrotask(next); },
              } : null;
              req.onsuccess();
              if (!key) tx.oncomplete();
            }
            queueMicrotask(next);
            return req;
          },
        }),
      };
      return tx;
    },
  };
  stub(t, 'IDBKeyRange', { bound: (...args) => args });
  stub(t, 'indexedDB', {
    open() {
      const request = { result: db };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  });
  return rows;
}

test('原音與智慧留白有獨立版本，原預設仍能命中升級前的整課快取', () => {
  assert.deepEqual(JSON.parse(first.signature), ['mp3-v1', first.content, 1, 1, 'auto', 0]);
  assert.equal(lockIdentity('a', 'one', cards, { preferReal: false }).signature, first.signature);
  assert.notEqual(lockIdentity('a', 'one', cards, { preferReal: true }).signature, first.signature);
  assert.match(versionLabel(second.signature), /原音優先.*中文後留白 智慧/);
});

test('清單只回傳此帳號摘要，移除時保留新版本、其他帳號與續播秒數', async t => {
  const rows = database(t);
  const storage = new Map();
  stub(t, 'localStorage', { setItem: storage.set.bind(storage), getItem: storage.get.bind(storage) });
  saveProgress(first, 0, 567);
  const files = await listLockFiles('a');
  assert.deepEqual(files.map(f => f.lessonId), ['one', 'two']);
  assert.equal(files[0].bytes, 5);
  assert.equal('file' in files[0], false);
  rows.get(second.key).savedAt = 123;
  const selection = files.concat(await listLockFiles('aa'));
  assert.deepEqual(await deleteLockFiles('a', selection), [first.key]);
  assert.deepEqual([...rows.keys()], [second.key, other.key]);
  assert.deepEqual(readProgress(first), { cardIndex: 0, ms: 567 });
  await assert.rejects(listLockFiles(''));
});

test('離線管理顯示容量，使用者可取消、移除單筆或全部，刪除後通知播放器', async t => {
  const rows = database(t);
  function element(tag) {
    return {
      tag, children: [], setAttribute() {},
      append(el) { this.children.push(el); },
      replaceChildren() { this.children = []; },
      querySelectorAll(name) {
        return this.children.flatMap(c => c.tag === name ? [c] : c.querySelectorAll(name));
      },
    };
  }
  const container = element('div');
  stub(t, 'document', { createElement: element });
  let yes = false;
  stub(t, 'confirm', () => yes);
  const removed = [];
  await renderDownloads(container, { workspaceId: 'a', lessons: [], onDeleted: keys => removed.push(...keys) });
  assert.match(container.querySelectorAll('summary')[0].textContent, /2 個音檔 · 1 KB/);
  const single = container.querySelectorAll('button')[1];
  await single.onclick();
  assert.equal(rows.size, 3);
  yes = true;
  await single.onclick();
  assert.deepEqual(removed, [first.key]);
  await container.querySelectorAll('button')[0].onclick();
  assert.deepEqual(removed, [first.key, second.key]);
  assert.deepEqual([...rows.keys()], [other.key]);
  assert.match(container.querySelectorAll('summary')[0].textContent, /0 個音檔/);
});
