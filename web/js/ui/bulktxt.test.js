// 62차 일괄 내려받기 흐름 — 고른 것(28차 편집 선택과 같은 것), txt 모으기(txt_texts·만든 txt·asset_get 되받기), 실패 → 다시 받기 → zip.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document ??= { addEventListener() {} };
const { selectedBoundaries, clearSelection, collectTxts, bulkDownload, bulkRetryable } = await import('./bulktxt.js');
const { selectionOf, setEditing } = await import('./boundary_edit.js');
const { bulkItems } = await import('../lib/bulktxt.js');

const sq = [[[46.6, 24.7], [46.61, 24.7], [46.61, 24.71]]];
const B = [
  { bid: 'ZD_001', assignee: '김봉근', status: '진행예정', polygon: sq },
  { bid: 'ZD_002', assignee: null, status: '진행예정', polygon: sq },
  { bid: 'ZD_003', assignee: '말릭1', status: '완료', polygon: null },
  { bid: 'M-1', kind: 'main', assignee: '김봉근', status: '진행예정', polygon: sq },
];
const enc = new TextEncoder();

// 가짜 서버: files = 이름 → 글(meta utf-8) | 이유. fails = 이름 → 처음 n번 실패.
function fakeServer(files, fails = {}) {
  const calls = [];
  const call = async (action, body) => {
    calls.push([action, body]);
    if (action === 'txt_files') return { alley: Object.keys(files).filter((n) => !n.startsWith('m/')), main: Object.keys(files).filter((n) => n.startsWith('m/')).map((n) => n.slice(2)) };
    const texts = {};
    const failed = {};
    const meta = {};
    for (const n of body.names) {
      const k = body.kind === 'boundary_main_txt' ? `m/${n}` : n;
      if (fails[k] > 0) {
        fails[k]--;
        failed[n] = 'rate_limited';
      } else if (typeof files[k] === 'string') {
        texts[n] = files[k];
        meta[n] = { encoding: 'utf-8', bytes: enc.encode(files[k]).length };
      } else failed[n] = files[k];
    }
    return { texts, failed, meta };
  };
  const callBytes = async (action, body) => {
    calls.push([action, body]);
    return enc.encode(`raw:${body.name}`).buffer;
  };
  return { call, callBytes, calls };
}

test('b62_selection_is_edit_selection_both_tables', () => {
  clearSelection();
  selectionOf('alley').add('ZD_002');
  selectionOf('main').add('M-1');
  assert.deepEqual(selectedBoundaries(B).map((b) => b.bid), ['ZD_002', 'M-1'], '두 표 모두, dash 순서');
  setEditing('alley', true); // 편집 켜도 같은 선택
  assert.deepEqual(selectedBoundaries(B).map((b) => b.bid), ['ZD_002', 'M-1']);
  setEditing('alley', false); // 28차: 편집을 끝내면 그 표 선택은 빈다
  assert.deepEqual(selectedBoundaries(B).map((b) => b.bid), ['M-1']);
  clearSelection();
  assert.equal(selectedBoundaries(B).length, 0);
});

test('b62_collect_uploaded_generated_and_fallback', async () => {
  const s = fakeServer({ 'ZD_001.txt': 'up1\r\n', 'm/1.txt': 'main1' });
  const items = bulkItems(B, await s.call('txt_files'), true);
  const seen = [];
  const { got, failed } = await collectTxts(items, { cityId: 7, call: s.call, callBytes: s.callBytes, onProgress: (i, n) => seen.push(`${i}/${n}`) });
  assert.deepEqual([...got.get('김봉근/ZD_001.txt')], [...enc.encode('up1\r\n')], '올린 txt 바이트 그대로');
  assert.deepEqual([...got.get('메인도로/김봉근/1.txt')], [...enc.encode('main1')]);
  assert.match(got.get('미배정/ZD_002.txt'), /^# KSA Explorer drive area v2\r\n\[Polygon\]/, '없으면 폴리곤으로 만든 txt');
  assert.deepEqual([...failed], [['말릭1/ZD_003.txt', 'no_polygon']]);
  assert.equal(seen.at(-1), '4/4');
  assert.equal(s.calls.filter(([a]) => a === 'asset_get').length, 0);
  // meta가 안 맞으면(옛 서버·not-utf-8) 그 파일만 asset_get으로 원래 바이트
  const old = { ...s, call: async (a, b) => ({ ...(await s.call(a, b)), meta: {} }) };
  const r = await collectTxts(items.slice(0, 1), { cityId: 7, call: old.call, callBytes: s.callBytes });
  assert.equal(new TextDecoder().decode(r.got.get('김봉근/ZD_001.txt')), 'raw:ZD_001.txt');
  assert.equal(bulkRetryable('no_polygon'), false);
  assert.equal(bulkRetryable('rate_limited'), true);
});

test('b88_collect_engine_auto_txt_or_polygon_only', async () => {
  const head = (await import('../lib/mapgeo.js')).boundaryTxt(sq);
  const linked = `${head}[SelectedLinkOffsets]\r\n5 24.70100 46.60500\r\n`;
  const lists = { alley: [], main: [], alley_auto: ['ZD_001.txt', 'ZD_002.txt'], main_auto: [] };
  const items = bulkItems(B.slice(0, 2), lists, false);
  assert.deepEqual(items.map((i) => i.file), [{ kind: 'boundary_txt_auto', name: 'ZD_001.txt', auto: true }, { kind: 'boundary_txt_auto', name: 'ZD_002.txt', auto: true }]);
  const call = async (action, body) => {
    assert.equal(body.kind, 'boundary_txt_auto');
    return { texts: { 'ZD_001.txt': linked, 'ZD_002.txt': 'old polygon' }, failed: {}, meta: {} };
  };
  const r = await collectTxts(items, { cityId: 7, call, callBytes: async () => assert.fail('asset_get 안 씀') });
  assert.equal(r.got.get('ZD_001.txt'), linked, '지금 폴리곤 것이면 링크 txt 그대로');
  assert.equal(r.got.get('ZD_002.txt'), head, '낡았으면 폴리곤만');
  assert.deepEqual([...r.polyOnly], ['ZD_002.txt']);
  assert.equal(r.failed.size, 0);
  const down = await collectTxts(items, { cityId: 7, call: async () => { throw new Error('net'); }, callBytes: async () => null });
  assert.deepEqual([down.got.size, down.failed.size, down.polyOnly.size], [2, 0, 2], '못 받아도 실패가 아니라 폴리곤만');
});

test('b62_bulk_fail_modal_retry_then_zip', async () => {
  clearSelection();
  const s = fakeServer({ 'ZD_001.txt': 'up1', 'm/1.txt': 'main1' }, { 'ZD_001.txt': 1 });
  const asks = [];
  const saved = [];
  const notes = [];
  const deps = {
    call: s.call,
    callBytes: s.callBytes,
    ask: async (total, got, failed) => {
      asks.push([total, got.size, [...failed]]);
      return asks.length === 1 ? 'retry' : 'go';
    },
    save: async (dir, name, data, type) => saved.push({ dir, name, data, type }),
    note: async (t, x) => notes.push([t, x]),
  };
  const dash = { city_id: 7, today: '2026-11-10', cities: [{ id: 7, name: '리야드' }] };
  await bulkDownload(dash, B, { label: '바운더리_전체', byAssignee: true }, deps);
  assert.deepEqual(asks[0], [4, 2, [['말릭1/ZD_003.txt', 'no_polygon'], ['김봉근/ZD_001.txt', 'rate_limited']]]);
  assert.deepEqual(asks[1], [4, 3, [['말릭1/ZD_003.txt', 'no_polygon']]], '다시 받기 = 다시 받을 수 있는 것만');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, '리야드_바운더리_전체_20261110.zip');
  assert.equal(saved[0].dir, null, 'zip은 다운로드 폴더(42차)');
  assert.equal(saved[0].type, 'application/zip');
  // zip 이름 목록(가운데 목록에서) — 3개, 조사자별 폴더
  const z = saved[0].data;
  const names = [];
  const v = new DataView(z.buffer);
  for (let p = v.getUint32(z.length - 6, true); v.getUint32(p, true) === 0x02014b50; p += 46 + v.getUint16(p + 28, true)) names.push(new TextDecoder().decode(z.subarray(p + 46, p + 46 + v.getUint16(p + 28, true))));
  assert.deepEqual(names.sort(), ['김봉근/ZD_001.txt', '메인도로/김봉근/1.txt', '미배정/ZD_002.txt'].sort());
  assert.deepEqual(notes[0][1], [notes[0][1][0], '폴리곤만 담은 txt 1개 — 링크 목록이 아직 없어 폴리곤만 담았습니다 — KSA Explorer가 열 때 폴리곤 안 링크를 고릅니다']); // 88차: ZD_002는 만든 txt
  assert.match(notes[0][1][0], /txt 3개/);
});

test('b62_bulk_cancel_makes_no_zip_and_single_uses_id_click', async () => {
  const s = fakeServer({}, {});
  const saved = [];
  const deps = { call: s.call, callBytes: s.callBytes, ask: async () => null, save: async () => saved.push(1), note: async () => {} };
  await bulkDownload({ city_id: 7 }, [B[2], B[2]], { label: 'x' }, deps); // 둘 다 폴리곤 없음 → 대화상자 → 취소
  assert.equal(saved.length, 0, '취소면 zip 없음');
  const one = [];
  await bulkDownload({ city_id: 7 }, [B[0]], { label: 'x', single: async (b, file) => one.push([b.bid, file]) }, deps);
  assert.deepEqual(one, [['ZD_001', null]], '한 개면 ID 클릭 길');
  assert.equal(saved.length, 0);
});

test('b77_selection_cleared_only_after_successful_download', async () => {
  const s = fakeServer({ 'ZD_001.txt': 'up1' });
  const dash = { city_id: 7, today: '2026-11-10', cities: [{ id: 7, name: '리야드' }] };
  const base = { call: s.call, callBytes: s.callBytes, save: async () => {}, note: async () => {} };
  const run = async (rows, deps, extra = {}) => {
    clearSelection();
    for (const b of rows) selectionOf(b.kind ?? 'alley').add(b.bid);
    await bulkDownload(dash, rows, { label: 'x', onSaved: () => clearSelection(), ...extra }, { ...base, ...deps });
    return selectedBoundaries(B).map((b) => b.bid);
  };
  assert.deepEqual(await run([B[0], B[1]], {}), [], 'zip 받으면 비운다');
  assert.deepEqual(await run([B[2], B[2]], { ask: async () => null }), ['ZD_003'], '취소면 그대로');
  assert.deepEqual(await run([B[0], B[1]], { call: async () => { throw new Error('x'); } }), ['ZD_001', 'ZD_002'], 'txt 목록 실패면 그대로');
  assert.deepEqual(await run([B[0]], {}, { single: async () => true }), [], '한 개 성공');
  assert.deepEqual(await run([B[0]], {}, { single: async () => false }), ['ZD_001'], '한 개 실패면 그대로');
  // 비운 뒤에도 다시 고르고 풀 수 있다(같은 Set)
  selectionOf('alley').add('ZD_001');
  selectionOf('alley').delete('ZD_001');
  assert.equal(selectedBoundaries(B).length, 0);
});

test('b81_link_group_bids_become_shp_folders_in_zip', async () => {
  clearSelection();
  const s = fakeServer({ 'ZD_001.txt': 'up1' });
  const saved = [];
  const notes = [];
  const asks = [];
  const L = (bid) => ({ bid, kind: 'main', assignee: '김봉근', status: '진행예정', polygon: [], link_idx: [1, 2] });
  const rows = [B[0], L('M-R1'), L('M-R2'), L('M-BAD')];
  const shps = async (cityId, all, wanted) => {
    assert.equal(cityId, 7);
    assert.equal(all.length, 5, '칸 되짚기 기준 = 그 도시 바운더리 전부');
    return new Map(wanted.map((b) => [b.bid, b.bid === 'M-BAD' ? { fail: 'no_links' } : { files: ['shp', 'shx', 'dbf', 'prj', 'cpg'].map((e) => ({ name: `${b.bid}.${e}`, data: e })) }]));
  };
  const deps = {
    call: s.call, callBytes: s.callBytes, shps,
    ask: async (total, got, failed) => (asks.push([total, got.size, [...failed]]), 'go'),
    save: async (dir, name, data, type) => saved.push({ name, data, type }),
    note: async (t, x) => notes.push([t, x]),
  };
  const dash = { city_id: 7, today: '2026-11-10', cities: [{ id: 7, name: '리야드' }], boundaries: [...rows, L('M-X')] };
  await bulkDownload(dash, rows, { label: '바운더리_선택' }, deps);
  assert.deepEqual(asks, [[4, 3, [['메인도로/M-BAD', 'no_links']]]], '실패는 bid 경로·이유');
  const z = saved[0].data;
  const names = [];
  const v = new DataView(z.buffer);
  for (let p = v.getUint32(z.length - 6, true); v.getUint32(p, true) === 0x02014b50; p += 46 + v.getUint16(p + 28, true)) names.push(new TextDecoder().decode(z.subarray(p + 46, p + 46 + v.getUint16(p + 28, true))));
  assert.deepEqual(names.sort(), ['ZD_001.txt', ...['M-R1', 'M-R2'].flatMap((b) => ['cpg', 'dbf', 'prj', 'shp', 'shx'].map((e) => `메인도로/${b}/${b}.${e}`))].sort());
  assert.match(notes[0][1], /txt 1개 · 링크 SHP 2개/);
  assert.equal(bulkRetryable('no_members'), false);
});
