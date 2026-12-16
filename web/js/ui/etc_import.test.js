// 32차 이전 ETC 들여오기: 폴더 훑기·이름 맞추기·미리보기 분류·병합 요청할 날 — DOM·실제 업로드는 e2e(etc_import_admin).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanEtcFiles, mapEtcName, classifyEtc, etcDayRows, stateSummary, mergeText, daysToMerge, etcTarget, CHECK_DAYS_PER_CALL, dayUploaded } from './etc_import.js';

const f = (path, size = 10) => ({ name: path.split('/').at(-1), webkitRelativePath: path, size });

test('scanEtcFiles: {날짜}_ETC 폴더 안이든 아무 데든 {YYYYMMDD}_{이름}_etc.db만, 날짜 순, 나머지는 ignored', () => {
  const { items, ignored } = scanEtcFiles([
    f('ETC/20261102_ETC/20261102_나_etc.db'),
    f('ETC/20261101_ETC/20261101_가_etc.db'),
    f('ETC/loose/20261101_USMAN_ETC.DB'), // 대소문자 무시
    f('ETC/20261101_ETC/memo.txt'),
    f('ETC/20261301_가_etc.db'), // 없는 날짜
    f('ETC/20991231_가_etc.db'), // 미래
    f('ETC/20261101__etc.db'), // 이름 없음
    f('ETC/20261103_빈_etc.db', 0), // 빈 파일
    f('ETC/ETC_병합/20261101_ETC/etc.db'),
  ], '2026-11-07');
  assert.deepEqual(items.map((i) => [i.day, i.raw]), [['2026-11-01', '가'], ['2026-11-01', 'USMAN'], ['2026-11-02', '나']]);
  assert.deepEqual(ignored, ['ETC/20261101_ETC/memo.txt', 'ETC/20261301_가_etc.db', 'ETC/20991231_가_etc.db', 'ETC/20261101__etc.db',
    'ETC/20261103_빈_etc.db', 'ETC/ETC_병합/20261101_ETC/etc.db']);
});

test('mapEtcName: 등록 사용자(대소문자 무시) > 별칭(그 사용자가 있을 때) > 시트 이름표 > 그대로', () => {
  const users = ['우스만', 'Kim', '가'];
  assert.deepEqual(mapEtcName('kim', users), { name: 'Kim', how: 'user' });
  assert.deepEqual(mapEtcName('usman', users), { name: '우스만', how: 'alias' });
  assert.deepEqual(mapEtcName('MALIK1', users), { name: 'MALIK1', how: 'unknown' }); // 말릭1이 사용자에 없음
  assert.deepEqual(mapEtcName('박씨', users, ['박씨']), { name: '박씨', how: 'sheet' });
  assert.deepEqual(mapEtcName('누구', users), { name: '누구', how: 'unknown' });
  assert.equal(etcTarget('2026-11-01', '우스만'), '20261101_우스만_etc.db');
});

test('classifyEtc: 새로 올림 / 이미 있음(같은 파일) / 내용 다름 → 건너뜀 / 중복 / 덜 올라간 자리는 새로', () => {
  const it = (day, name, md5, size = 10) => ({ file: { size }, day, raw: name, name, how: 'user', md5 });
  const remote = {
    '2026-11-01': { files: [{ name: '20261101_가_etc.db', md5: 'a' }, { name: '20261101_나_ETC.db', md5: 'x' }, { name: '20261101_다_etc.db', md5: '' }] },
  };
  const plan = classifyEtc([
    it('2026-11-01', '가', 'a'), it('2026-11-01', '나', 'b'), it('2026-11-01', '다', 'c'), it('2026-11-02', '가', 'd'),
    it('2026-11-02', '가', 'e'), it('2026-11-02', '라', 'f', 300 * 1024 * 1024),
  ], remote);
  assert.deepEqual(plan.map((p) => p.state), ['same', 'differs', 'new', 'new', 'dup', 'too_big']);
  const rows = etcDayRows(plan);
  assert.deepEqual(rows.map((r) => [r.day, r.files, r.newCount]), [['2026-11-01', 3, 1], ['2026-11-02', 3, 1]]);
  assert.equal(stateSummary(rows[0].states), '이미 있음(같은 파일) 1 · 이미 있음(내용 다름 → 건너뜀, 덮어쓰지 않음) 1 · 새로 올림 1');
  const tagged = etcDayRows(classifyEtc([{ ...it('2026-11-03', '우스만', 'z'), raw: 'USMAN', how: 'alias' }, { ...it('2026-11-03', '누구', 'y'), how: 'unknown' }], {}));
  assert.deepEqual(tagged[0].names, ['우스만 (USMAN → 별칭)', '누구 (등록 안 된 이름)']);
});

test('daysToMerge·mergeText: 올린 날 + 같은 파일이 이미 있는데 병합이 안 끝난 날, 상태 글자', () => {
  const plan = [{ day: '2026-11-01', state: 'same' }, { day: '2026-11-02', state: 'same' }, { day: '2026-11-03', state: 'differs' }, { day: '2026-11-04', state: 'new' }];
  const merges = { '2026-11-01': { status: '완료' }, '2026-11-02': { status: '실패' } };
  assert.deepEqual(daysToMerge(plan, new Set(['2026-11-04']), merges), ['2026-11-02', '2026-11-04']);
  assert.deepEqual(['대기', '병합 중', '완료', '없음', null].map((s) => mergeText({ status: s })), ['병합 대기', '병합 중', '완료', '그날 ETC 없음', '—']);
  assert.equal(mergeText({ status: '실패', error: 'x'.repeat(50) }), `실패 — ${'x'.repeat(40)}…`);
});

test('리뷰 m4·m5: 확인 묶음은 30일씩, 그날 파일이 전부 내용 다름으로 끝나면 올린 날이 아니다', () => {
  assert.equal(CHECK_DAYS_PER_CALL, 30);
  assert.equal(dayUploaded([{ skip: true }, { skip: true, differs: true }]), true);
  assert.equal(dayUploaded([{ skip: true, differs: true }, { skip: true, differs: true }]), false);
  assert.throws(() => dayUploaded([{ skip: true }, { url: 'u' }]), (e) => e.code === 'verify');
});
