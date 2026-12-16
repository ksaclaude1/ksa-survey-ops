import test from 'node:test';
import assert from 'node:assert/strict';
import { pickKey, loadPicks, savePicks, pickedNames, surveyDbBlock, surveyItems, surveyZipName } from './surveydb.js';

const subs = [{ name: '가', state: '완료' }, { name: '나', state: '없음' }];
const people = ['가', '나', '다']; // 다 = 미완료

test('기본 선택 = 그날 완료만(없음·미완료 제외), 덮어쓰기가 이긴다', () => {
  assert.deepEqual(pickedNames(people, subs, {}), ['가']);
  assert.deepEqual(pickedNames(people, subs, { 가: false, 다: true }), ['다']);
  // 새로 올린 사람은 저절로 — 직접 끈 사람은 그대로 꺼짐
  const later = [...subs, { name: '다', state: '완료' }];
  assert.deepEqual(pickedNames(people, later, {}), ['가', '다']);
  assert.deepEqual(pickedNames(people, later, { 다: false }), ['가']);
});

test('저장 = 사용자·도시·날짜 키, 못 읽거나 깨지면 {}', () => {
  const m = new Map();
  const store = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
  const key = pickKey('나', 3, '2026-11-10');
  assert.equal(key, 'ksa.surveyPick.나.3.2026-11-10');
  savePicks(key, { 가: false }, store);
  assert.deepEqual(loadPicks(key, store), { 가: false });
  assert.deepEqual(loadPicks(pickKey('나', 3, '2026-11-09'), store), {});
  m.set(key, '{broken');
  assert.deepEqual(loadPicks(key, store), {});
  const boom = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); } };
  assert.deepEqual(loadPicks(key, boom), {});
  savePicks(key, {}, boom); // 던지지 않음
});

test('버튼 꺼짐 이유 · zip 경로(조사자별 폴더) · 이름', () => {
  assert.equal(surveyDbBlock([], subs), '조사자를 고르세요');
  assert.equal(surveyDbBlock(['나', '다'], subs), '고른 조사자가 올린 조사DB가 없습니다');
  assert.equal(surveyDbBlock(['가'], subs), null);
  assert.deepEqual(surveyItems([{ name: '가', files: [{ rel: 'DB/a.db', size: 3 }] }, { name: '나', files: [] }], '2026-11-24'),
    [{ name: '가', rel: 'DB/a.db', size: 3, path: '20261124_가(조사DB)/DB/a.db' }]);
  assert.equal(surveyZipName('리야드', '2026-11-10'), '리야드_조사DB_20261110.zip');
  assert.equal(surveyZipName(undefined, '2026-11-10'), '조사DB_20261110.zip');
});
