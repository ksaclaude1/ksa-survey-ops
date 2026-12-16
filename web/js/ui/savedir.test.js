// 42차 폴더 고르기(사용자 "C드라이브는 안되는데 되게 해줘") — 처음 한 번 안내, startIn·id, 못 고르면(AbortError) 고르기 대화상자.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickFolder, PICK_HINT, PICK_FAIL } from './savedir.js';

const abort = () => Object.assign(new Error('a'), { name: 'AbortError' });
const memStore = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) };
};
// answers = 대화상자마다 돌려줄 값(차례대로), picks = 고르기 창마다 돌려줄 값(Error면 던짐)
function world(answers, picks, store = memStore()) {
  const asked = [];
  const opts = [];
  const d = {
    store,
    ask: async (title, buttons, text) => (asked.push({ title, buttons: buttons.map(([l, v]) => [l, v]), text }), answers.shift()),
    picker: async (o) => {
      opts.push(o);
      const r = picks.shift();
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { d, asked, opts };
}

test('b42 pickFolder: 처음 한 번만 안내 → [폴더 고르기] → 창(startIn 다운로드, 목적 id)', async () => {
  const store = memStore();
  const w = world(['pick'], [{ name: 'KSA' }], store);
  assert.deepEqual(await pickFolder('ksa-save', w.d), { name: 'KSA' });
  assert.deepEqual(w.asked, [{ title: '저장 폴더 고르기', buttons: [['폴더 고르기', 'pick']], text: PICK_HINT }]);
  assert.deepEqual(w.opts, [{ id: 'ksa-save', mode: 'readwrite', startIn: 'downloads' }]);
  const again = world([], [{ name: 'B' }], store); // 두 번째부터는 안내 없이 바로 창
  assert.deepEqual(await pickFolder('ksa-save', again.d), { name: 'B' });
  assert.deepEqual(again.asked, []);
  assert.equal(PICK_HINT, 'C:\\ 바로 아래나 사용자 폴더 자체는 브라우저가 막습니다 — 그 안에 폴더를 하나 만들어 고르세요 (예: C:\\KSA)');
});

test('b42 pickFolder: 안내를 닫으면 창을 안 연다', async () => {
  const w = world([null], []);
  assert.equal(await pickFolder('ksa-save', w.d), null);
  assert.deepEqual(w.opts, []);
});

test('b42 pickFolder: AbortError(취소·막힌 폴더) → [다시 고르기]/[다운로드 폴더로 받기]/[취소]', async () => {
  const seen = memStore();
  seen.setItem('ksa_pick_hint_seen', '1');
  const fail = { title: '폴더를 고르지 못했습니다', buttons: [['다시 고르기', 'retry'], ['다운로드 폴더로 받기', 'download'], ['취소', null]], text: [PICK_FAIL, PICK_HINT] };
  assert.equal(PICK_FAIL, '폴더를 고르지 않았거나 브라우저가 그 폴더를 막았습니다');
  // 다시 고르기 → 두 번째 창에서 고름
  let w = world(['retry'], [abort(), { name: 'C' }], seen);
  assert.deepEqual(await pickFolder('ksa-save', w.d), { name: 'C' });
  assert.deepEqual([w.asked, w.opts.length], [[fail], 2]);
  // 다운로드 폴더로 받기
  w = world(['download'], [abort()], seen);
  assert.equal(await pickFolder('ksa-save', w.d), 'download');
  // 취소(·닫기) → 조용히
  w = world([null], [abort()], seen);
  assert.equal(await pickFolder('ksa-save', w.d), null);
  assert.equal(w.opts.length, 1);
});

test('b42 pickFolder: 다른 오류(권한 등)는 던진다 · 보관함이 막혀도 동작', async () => {
  const denied = Object.assign(new Error('d'), { name: 'NotAllowedError' });
  const broken = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } };
  const w = world(['pick'], [denied], broken);
  await assert.rejects(pickFolder('ksa-save', w.d), { name: 'NotAllowedError' });
  assert.equal(w.asked.length, 1); // 보관함을 못 읽으면 안내를 보여 준다
});
