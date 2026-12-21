import test from 'node:test';
import assert from 'node:assert/strict';
import { filterNotices, hasNewNotice, CATEGORIES, noticeFileName, isImage, NOTICE_EXT, MAX_NOTICE_FILE, getNoticeFile } from './notices.js';

test('12-21 공지 첨부 한 개 500 MB까지 · 받기는 크기를 넘겨 조각으로(callBytesRanged)', async () => {
  assert.equal(MAX_NOTICE_FILE, 500 * 1024 * 1024);
  const seen = [];
  await getNoticeFile({ name: 'nx_a.zip', size: 300 }, (...a) => { seen.push(a); return new ArrayBuffer(0); });
  assert.deepEqual(seen, [['notice_file_get', { name: 'nx_a.zip' }, 300]]);
});

const L = [
  { id: 1, category: '일반', title: '제다 조사 일정', body: '11월 말까지', author: '배준호' },
  { id: 2, category: '작업', title: '업로더 v31', body: 'ETC 내려받기 버튼 추가', author: '관리자' },
  { id: 3, category: '일반', title: '휴무 안내', body: '금요일 휴무', author: '배준호' },
];

test('b149 filterNotices: 낱말 모두 포함(제목·내용·카테고리·작성자, 대소문자 무시) + 카테고리', () => {
  assert.deepEqual(filterNotices(L, '').map((n) => n.id), [1, 2, 3]);
  assert.deepEqual(filterNotices(L, 'etc').map((n) => n.id), [2]);
  assert.deepEqual(filterNotices(L, '배준호 휴무').map((n) => n.id), [3]);
  assert.deepEqual(filterNotices(L, '  일반  ').map((n) => n.id), [1, 3]);
  assert.deepEqual(filterNotices(L, '', '작업').map((n) => n.id), [2]);
  assert.deepEqual(filterNotices(L, '휴무', '작업'), []);
});

test('b149 hasNewNotice: 최신 id가 본 것보다 크면 새 글 · 없으면 아님', () => {
  assert.equal(hasNewNotice(null, 0), false);
  assert.equal(hasNewNotice({ id: 3 }, 0), true);
  assert.equal(hasNewNotice({ id: 3 }, 3), false);
  assert.equal(hasNewNotice({ id: 4 }, 3), true);
  assert.ok(CATEGORIES.length >= 1);
});

test('12-16 공지 첨부 이름: n{시각}{임의}_원래이름(쓸 수 없는 글자 _, 끝 90자), 서버 NOTICE_RE 모양', () => {
  const re = /^n[0-9a-z]{6,24}_[^/\\:*?"<>|\x00-\x1f]{1,90}$/u;
  const a = noticeFileName('현장 사진.PNG', 1_765_000_000_000, 0.5);
  assert.match(a, re);
  assert.ok(a.endsWith('_현장 사진.PNG'));
  assert.match(noticeFileName('a/b:c?.pdf', 1, 0), /_a_b_c_\.pdf$/);
  assert.match(noticeFileName('끝점.', 1, 0), re);
  const long = noticeFileName('가'.repeat(200) + '.xlsx', 1, 0);
  assert.match(long, re);
  assert.ok(long.endsWith('.xlsx'));
  assert.ok(isImage('x.JPG') && !isImage('x.pdf'));
  assert.ok(NOTICE_EXT.includes('.pdf') && !NOTICE_EXT.includes('.exe'));
});