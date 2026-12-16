// 118차: fetchItems는 최대 concurrency개를 동시에 받고, 실패는 failed에 모은다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchItems } from './surveydb.js';

test('b118_fetch_items_concurrent_and_collects_failures', async () => {
  let live = 0;
  let peak = 0;
  const get = async (_a, { name }) => {
    live++;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 5));
    live--;
    if (name === 'x') throw Object.assign(new Error('e'), { code: 'not_found' });
    return new Uint8Array([1]);
  };
  const items = ['a', 'b', 'x', 'c', 'd'].map((n) => ({ name: n, rel: 'DB/f', size: 1, path: `${n}/DB/f` }));
  const seen = [];
  const { got, failed } = await fetchItems('2026-11-24', items, { get, onProgress: (i, n) => seen.push(`${i}/${n}`) });
  assert.equal(peak, 3);
  assert.deepEqual([...got.keys()].sort(), ['a/DB/f', 'b/DB/f', 'c/DB/f', 'd/DB/f']);
  assert.deepEqual([...failed], [['x/DB/f', 'not_found']]);
  assert.deepEqual(seen, ['0/5', '1/5', '2/5', '3/5', '4/5']);
  assert.deepEqual(await fetchItems('d', [], { get }), { got: new Map(), failed: new Map() });
});

test('b122_survey_download_to_picked_folder', async () => {
  const { surveyDownload } = await import('./surveydb.js');
  globalThis.document ??= { querySelector: () => null }; // 진행 글자 자리(화면 없음)
  const dir = { name: 'KSA' };
  const saved = [];
  const notes = [];
  const dash = { today: '2026-11-24', me: { name: '관' }, city_id: 1, surveyors: [], submissions: [], cities: [] };
  await surveyDownload(dash, {
    pick: async () => dir,
    call: async () => ({ people: [{ name: '배준호', files: [{ rel: 'DB/a.db', size: 1 }, { rel: 'b.db', size: 1 }] }] }),
    get: async () => new Uint8Array([1]),
    saveAt: async (h, path) => saved.push([h.name, path]),
    save: async () => assert.fail('zip으로 받으면 안 된다'),
    note: async (t) => notes.push(t),
  });
  assert.deepEqual(saved.sort(), [['KSA', '20261124_배준호(조사DB)/DB/a.db'], ['KSA', '20261124_배준호(조사DB)/b.db']]);
  assert.deepEqual(notes, ['내려받았습니다']);
  let called = false;
  await surveyDownload(dash, { pick: async () => null, call: async () => { called = true; } }); // 취소면 아무것도 안 받는다
  assert.equal(called, false);
});
