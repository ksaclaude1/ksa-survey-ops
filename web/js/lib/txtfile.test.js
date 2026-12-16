import { test } from 'node:test';
import assert from 'node:assert/strict';
import { txtFor, txtName, dlTxtFor } from './txtfile.js';

test('txt_for_maps_bid_to_original_file_name', () => {
  const lists = { alley: ['ZD_001.txt', 'zd_002.TXT', 'M-9.txt'], main: ['9978-7170-14.txt', 'M-1.txt'] };
  assert.deepEqual(txtFor({ bid: 'ZD_001' }, lists), { kind: 'boundary_txt', name: 'ZD_001.txt' });
  assert.deepEqual(txtFor({ bid: 'ZD_002', kind: 'alley' }, lists), { kind: 'boundary_txt', name: 'zd_002.TXT' }); // 원래 이름 그대로
  assert.equal(txtFor({ bid: 'ZD_003' }, lists), null);
  // 메인도로: 가져오기가 'M-'를 붙인 ID — txt는 붙기 전 이름이든 이미 붙은 이름이든
  assert.deepEqual(txtFor({ bid: 'M-9978-7170-14', kind: 'main' }, lists), { kind: 'boundary_main_txt', name: '9978-7170-14.txt' });
  assert.deepEqual(txtFor({ bid: 'M-1', kind: 'main' }, lists), { kind: 'boundary_main_txt', name: 'M-1.txt' });
  assert.equal(txtFor({ bid: 'M-9', kind: 'main' }, lists), null); // 골목 폴더의 txt는 메인 칸에 안 붙는다
  assert.equal(txtFor({ bid: 'ZD_001' }, null), null); // 목록을 아직 못 받음
});

test('b88_dl_txt_for_prefers_uploaded_then_engine_auto', () => {
  const lists = { alley: ['ZD_001.txt'], main: [], alley_auto: ['ZD_001.txt', 'ZD_002.txt'], main_auto: ['9978.txt'] };
  assert.deepEqual(dlTxtFor({ bid: 'ZD_001' }, lists), { kind: 'boundary_txt', name: 'ZD_001.txt' }, '올린 txt가 먼저');
  assert.deepEqual(dlTxtFor({ bid: 'ZD_002' }, lists), { kind: 'boundary_txt_auto', name: 'ZD_002.txt', auto: true });
  assert.deepEqual(dlTxtFor({ bid: 'M-9978', kind: 'main' }, lists), { kind: 'boundary_main_txt_auto', name: '9978.txt', auto: true });
  assert.equal(dlTxtFor({ bid: 'ZD_003' }, lists), null);
  assert.equal(dlTxtFor({ bid: 'ZD_002' }, { alley: [], main: [] }), null, '옛 Edge(auto 키 없음)');
  assert.equal(dlTxtFor({ bid: 'ZD_002' }, null), null);
  assert.equal(txtFor({ bid: 'ZD_002' }, lists), null, '다시 계산(txtFor)은 엔진 txt를 안 본다');
});

test('txt_name_maps_back_to_same_bid', () => {
  for (const b of [{ bid: 'ZD_001' }, { bid: 'M-9978-7170-14', kind: 'main' }, { bid: 'M-ZD_001', kind: 'main' }]) {
    const name = txtName(b);
    const lists = (b.kind === 'main') ? { alley: [], main: [name] } : { alley: [name], main: [] };
    assert.equal(txtFor(b, lists)?.name, name, b.bid);
  }
  assert.equal(txtName({ bid: 'M-ZD_001', kind: 'main' }), 'ZD_001.txt'); // 메인 SHP 가져오기는 SHP ID(ZD_001)로 txt를 찾는다
});

