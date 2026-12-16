// 34차 통제정보 — 버튼 상태·PAR 모양·[설정] 줄 글자.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { controlState, parValue, parLine, parTitle, runLine, PAR_RE, downloadBody, updatedText, n1ParValue } from './control_info.js';
import { byteRanges, callBytesRanged } from '../api.js';

test('12-09 n1ParValue: OCI PAR 모양(버킷 아무거나, 끝 / 있든 없든) · 다른 주소는 null', () => {
  const u = 'https://ab.objectstorage.me-riyadh-1.oci.customer-oci.com/p/T0k-en_/n/ns1/b/delivery/o/';
  assert.equal(n1ParValue(` ${u} `), u);
  assert.equal(n1ParValue(u.slice(0, -1)), u.slice(0, -1));
  assert.equal(n1ParValue('https://example.com/p/x/n/y/b/z/o/'), null);
  assert.equal(n1ParValue(''), null);
});

const PAR = 'https://ns1.objectstorage.me-jeddah-1.oci.customer-oci.com/p/TOK_en-1/n/ns1/b/prod_partner_common/o/';

test('controlState: 없음·PAR 만료·완료·공사 없음', () => {
  assert.equal(controlState(null, false), null); // 못 받음(옛 서버) → 버튼 없음
  assert.deepEqual(controlState({ latest: null, days: [], run: null }, false), { enabled: false, text: '아직 받은 통제정보가 없습니다', warn: null });
  const expired = { status: '실패', error: 'PAR 만료' };
  assert.deepEqual(controlState({ latest: null, days: [], run: expired }, false),
    { enabled: false, text: 'PAR 만료 — 관리자에게 알려 주세요', warn: null });
  assert.equal(controlState({ latest: null, days: [], run: expired }, true).text, 'PAR 만료 — [설정]에서 새 링크를 넣어 주세요');
  const latest = { day: '2026-11-07', status: '완료', count: 1234, size: 10, file_name: 'a.zip' };
  assert.deepEqual(controlState({ latest, days: [latest], run: { status: '완료' } }, false),
    { enabled: true, text: '통제구간 1,234건 · 2026-11-07 기준', warn: null });
  assert.equal(controlState({ latest, days: [latest], run: expired }, false).warn, 'PAR 만료 — 관리자에게 알려 주세요'); // 지난 파일은 받되 경고
  assert.equal(controlState({ latest, days: [latest], run: { status: '실패', error: 'x' } }, false).warn, null);
  assert.deepEqual(controlState({ latest: { day: '2026-11-07', status: '없음', count: 0 }, days: [], run: null }, false),
    { enabled: false, text: '진행 중 통제구간 없음 · 2026-11-07 기준', warn: null });
});

test('parValue: 끝 / 붙임·공백 제거·버킷 검사', () => {
  assert.equal(parValue(` ${PAR.slice(0, -1)} `), PAR);
  assert.equal(parValue(PAR), PAR);
  for (const bad of ['', null, PAR.replace('prod_', 'stg_'), PAR.replace('https', 'http'), `${PAR}ref/x`]) assert.equal(parValue(bad), null, bad);
  assert.ok(PAR_RE.test(PAR));
});

test('parLine·runLine', () => {
  assert.equal(parLine({ par_set: false }), 'PAR: 설정 안 됨 — 아래에 링크를 넣어 주세요');
  assert.equal(parLine({ par_set: true, par_saved_at: '2026-11-06T22:30:00Z' }), 'PAR: 설정됨'); // 40차: 날짜는 툴팁으로
  assert.equal(parTitle({ par_set: true, par_saved_at: '2026-11-06T22:30:00Z' }), '2026-11-07 저장'); // 리야드 날짜
  assert.equal(parTitle({ par_set: false }), '');
  assert.equal(runLine(null), '마지막 받기: 아직 없음 — 매일 06:30(리야드)에 받습니다');
  assert.equal(runLine({ day: '2026-11-07', status: '완료', total: 339587, kept: 12345 }), '마지막 받기: 2026-11-07 · 완료 — 원본 339,587건 중 진행 중 12,345건');
  assert.equal(runLine({ day: '2026-11-07', status: '실패', error: 'PAR 만료' }), '마지막 받기: 2026-11-07 · PAR 만료 — 새 링크를 넣어 주세요');
  assert.equal(runLine({ day: '2026-11-07', status: '실패', error: 'OCI x 500' }), '마지막 받기: 2026-11-07 · 실패 — OCI x 500');
  assert.equal(runLine({ day: '2026-11-07', status: '대기' }), '마지막 받기: 2026-11-07 · 대기…');
});

test('callBytesRanged: 작으면 한 번, 크면 조각마다 size·body 같이', async () => {
  const MB = 1024 * 1024;
  const seen = [];
  const get = async (action, body) => {
    seen.push([action, body]);
    return new ArrayBuffer(body.length ?? 3);
  };
  assert.equal((await callBytesRanged('control_info_get', { city_id: 1 }, 3, get)).byteLength, 3);
  assert.deepEqual(seen, [['control_info_get', { city_id: 1 }]]);
  seen.length = 0;
  const blob = await callBytesRanged('control_info_get', { city_id: 1, day: '2026-11-01' }, 101 * MB, get);
  assert.equal(blob.size, 101 * MB);
  assert.equal(seen.length, byteRanges(101 * MB).length);
  assert.ok(seen.every(([a, b]) => a === 'control_info_get' && b.city_id === 1 && b.day === '2026-11-01' && b.size === 101 * MB));
});

test('downloadBody: 최신이어도 늘 고른 날을 보낸다(리뷰 m5 — 화면을 연 사이 새 파일이 생겨도 이름·내용이 맞게)', () => {
  assert.deepEqual(downloadBody(3, { day: '2026-11-07' }), { city_id: 3, day: '2026-11-07' });
});

// ---- 42차: 폴더 고르기·풀기 없이 zip 그대로, 이름은 {도시}_통제구간_{YYYYMMDD}.zip(기준 날) ----
const { ciFileName, ciDoneText } = await import('./control_info.js');

test('b42 ciFileName·ciDoneText: 통제구간 이름(서버·Drive 이름과 상관없이)과 대화상자 글', () => {
  assert.equal(ciFileName('테스트시', '2026-11-07'), '테스트시_통제구간_20261107.zip');
  assert.equal(ciFileName(undefined, '2026-11-01'), '도시_통제구간_20261101.zip');
  assert.equal(ciDoneText(1234, '2026-11-07'), '통제구간 1,234건 · 2026-11-07 기준 — 다운로드 폴더에 zip으로 받았습니다');
  assert.equal(ciDoneText(undefined, '2026-11-07'), '통제구간 0건 · 2026-11-07 기준 — 다운로드 폴더에 zip으로 받았습니다');
});

test('39차 updatedText: finished_at → 리야드 "최신 업데이트 YYYY-MM-DD HH:mm", 없으면 null', () => {
  assert.equal(updatedText('2026-11-06T22:05:09.123Z'), '최신 업데이트 2026-11-07 01:05'); // UTC+3, 날짜도 넘어감
  assert.equal(updatedText('2026-11-07T03:30:00+00:00'), '최신 업데이트 2026-11-07 06:30');
  for (const none of [null, undefined, '', 'x']) assert.equal(updatedText(none), null);
});

test('39차 controlState: "없음"의 이유(아마나 못 고름·리야드)는 그 글 그대로', () => {
  const latest = { day: '2026-11-07', status: '없음', count: 0, error: '통제정보 아마나를 [도시 설정]에서 골라 주세요' };
  assert.deepEqual(controlState({ latest, days: [], run: null }, false),
    { enabled: false, text: '통제정보 아마나를 [도시 설정]에서 골라 주세요', warn: null });
});
