import test from 'node:test';
import assert from 'node:assert/strict';
import { practiceLessons, DEFAULT_SHEET_URL, state, currentLesson } from '../src/state.js';

test('主站移除 R1-1，保留完整來源、自訂課表和其他課程', () => {
  const source = [
    { id: 'gid-1976565145', title: 'R1-1', cards: [{ thai: 'ก' }] },
    { id: 'gid-2', title: '初 1', cards: [{ thai: 'ข' }] },
  ];
  assert.deepEqual(practiceLessons(source, DEFAULT_SHEET_URL), [source[1]]);
  assert.equal(practiceLessons(source, 'custom'), source);
  state.lessons = practiceLessons(source, '');
  assert.equal(source.length, 2);
  state.currentLessonId = '__ALL__';
  assert.deepEqual(currentLesson().cards.map(c => c.thai), ['ข']);
  state.currentLessonId = '__SEARCH__';
  state.searchQuery = 'ก';
  assert.equal(currentLesson().cards.length, 0);
});
