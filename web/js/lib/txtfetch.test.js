import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchTxtTexts, txtFailText, txtRetryable } from './txtfetch.js';

// 가짜 서버: files = 이름 → 글 | 이유. calls에 보낸 묶음을 남긴다.
function fake(files, { throwOn = null, budget = Infinity } = {}) {
  const calls = [];
  const call = async (action, body) => {
    calls.push(body.names);
    if (throwOn && calls.length === throwOn.at) throw Object.assign(new Error(throwOn.code), { code: throwOn.code });
    const texts = {};
    const failed = {};
    let n = 0;
    for (const name of body.names) {
      const v = files[name];
      if (v === undefined) failed[name] = 'not_found';
      else if (v.startsWith('!')) failed[name] = v.slice(1);
      else if (n >= budget) failed[name] = 'budget';
      else {
        texts[name] = v;
        n++;
      }
    }
    assert.equal(action, 'txt_texts');
    return { texts, failed };
  };
  return { call, calls };
}

test('묶음으로 받는다 — 요청 수 = ceil(n / batch), 진행 줄', async () => {
  const files = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`ZD_${i}.txt`, `t${i}`]));
  const { call, calls } = fake(files);
  const seen = [];
  const r = await fetchTxtTexts(call, 7, 'boundary_txt', Object.keys(files), { onProgress: (d, t) => seen.push(`${d}/${t}`) });
  assert.deepEqual(calls.map((c) => c.length), [50, 50, 20]);
  assert.equal(r.texts.size, 120);
  assert.equal(r.failed.size, 0);
  assert.deepEqual(seen, ['0/120', '50/120', '100/120', '120/120']);
});

test('실패는 이름마다 이유 — 묶음 하나가 통째로 끊기면 그 묶음 이름 전부, 나머지 묶음은 그대로', async () => {
  const files = { 'a.txt': 'A', 'b.txt': '!rate_limited', 'c.txt': '!not_ready', 'd.txt': 'D' };
  const { call } = fake(files, { throwOn: { at: 2, code: 'timeout' } });
  const r = await fetchTxtTexts(call, 1, 'boundary_txt', ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'], { batch: 3 });
  assert.deepEqual([...r.texts], [['a.txt', 'A']]);
  assert.deepEqual(Object.fromEntries(r.failed), { 'b.txt': 'rate_limited', 'c.txt': 'not_ready', 'd.txt': 'timeout', 'e.txt': 'timeout' });
});

test('budget은 다음 묶음으로 다시(조용히 빠지지 않음), 진척 없으면 too_large', async () => {
  const files = { 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C' };
  const { call, calls } = fake(files, { budget: 2 });
  const r = await fetchTxtTexts(call, 1, 'boundary_txt', ['a.txt', 'b.txt', 'c.txt']);
  assert.deepEqual(calls, [['a.txt', 'b.txt', 'c.txt'], ['c.txt']]);
  assert.equal(r.texts.size, 3);
  const stuck = fake({ 'x.txt': 'X' }, { budget: 0 });
  assert.deepEqual(Object.fromEntries((await fetchTxtTexts(stuck.call, 1, 'boundary_txt', ['x.txt'])).failed), { 'x.txt': 'too_large' });
});

test('옛 서버(400)·한도 코드를 이유로 바꾼다, 문구·다시 받을 수 있는지', async () => {
  const { call } = fake({}, { throwOn: { at: 1, code: 'bad_request' } });
  assert.deepEqual(Object.fromEntries((await fetchTxtTexts(call, 1, 'boundary_txt', ['a.txt'])).failed), { 'a.txt': 'old_server' });
  const busy = fake({}, { throwOn: { at: 1, code: 'drive_busy' } });
  assert.deepEqual(Object.fromEntries((await fetchTxtTexts(busy.call, 1, 'boundary_txt', ['a.txt'])).failed), { 'a.txt': 'rate_limited' });
  assert.equal(txtFailText('rate_limited'), 'Drive 요청 한도, 다시 시도하세요');
  assert.equal(txtFailText('weird'), '받지 못함(weird)');
  assert.deepEqual(['rate_limited', 'timeout', 'not_found', 'bad_txt', 'bad_offsets', 'not_ready'].map(txtRetryable), [true, true, true, false, false, false]);
});

test('모달 실패 목록 — 이름·이유, 못 받은 것만 다시 받기 대상', async () => {
  const { txtFailList } = await import('./txtfetch.js');
  const want = [{ bid: 'ZD_017', name: 'ZD_017.txt' }, { bid: 'zd_002', name: 'ZD_002.TXT' }, { bid: 'A', name: 'a.txt' }, { bid: 'N', name: 'n.txt' }];
  const failed = new Map([['ZD_017.txt', 'rate_limited'], ['n.txt', 'not_ready']]);
  const list = txtFailList([{ bid: 'ZD_017', reason: 'missing' }, { bid: 'ZD_002', reason: 'bad_offsets' }, { bid: 'A', reason: 'missing' }, { bid: 'N', reason: 'missing' }], want, failed);
  assert.deepEqual(list.map((f) => [f.text, f.retry]), [
    ['a.txt — Drive 오류, 다시 시도하세요', true], // 이유 없이 빠진 것도 조용히 넘기지 않는다
    ['n.txt — 내용이 없음 — 아직 올라가는 중이거나 Google 문서 형식입니다(txt로 다시 올려 주세요)', false],
    ['ZD_002.TXT — 링크 번호가 지금 링크 SHP 범위 밖 — 다른 도로망 판으로 만든 txt입니다', false],
    ['ZD_017.txt — Drive 요청 한도, 다시 시도하세요', true],
  ]);
});

test('54차: meta(인코딩·바이트)를 이름별로 모으고, bad_txt 줄엔 단서(첫 줄·인코딩·크기)를 붙인다', async () => {
  const { txtFailList } = await import('./txtfetch.js');
  const call = async () => ({ texts: { 'a.txt': 'A', 'b.txt': 'B' }, failed: {}, meta: { 'a.txt': { encoding: 'utf-16le', bytes: 5800 } } });
  const r = await fetchTxtTexts(call, 1, 'boundary_txt', ['a.txt', 'b.txt']);
  assert.deepEqual(Object.fromEntries(r.meta), { 'a.txt': { encoding: 'utf-16le', bytes: 5800 } }); // 옛 서버(meta 없음)면 비어 있다
  const want = [{ bid: 'A', name: 'a.txt' }, { bid: 'B', name: 'b.txt' }];
  const bad = [{ bid: 'A', reason: 'bad_txt' }, { bid: 'B', reason: 'bad_txt' }];
  const list = txtFailList(bad, want, new Map(), (n) => (n === 'a.txt' ? "첫 줄: 'x', 인코딩 utf-16le, 5.7 KB" : ''));
  assert.deepEqual(list.map((f) => f.text), [
    "a.txt — KSA txt 형식이 아님 (첫 줄: 'x', 인코딩 utf-16le, 5.7 KB)",
    'b.txt — KSA txt 형식이 아님([Polygon]·[SelectedLinkOffsets] 줄 확인)', // 단서 없으면 예전 문구
  ]);
});
