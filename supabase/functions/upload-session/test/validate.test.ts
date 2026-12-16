import test from 'node:test';
import assert from 'node:assert/strict';
import rules from '../../_shared/upload_rules.json' with { type: 'json' };
import { HttpError } from '../errors.ts';
import { validateDay, validateRel, validateFile, validateFileCount, validSegment, isPastDay } from '../validate.ts';

const NOW = new Date('2026-11-02T00:00:00Z'); // 오늘(UTC+3) = 20261102
const DAY = '20261031';

function rejects(fn: () => void, status: number, code: string) {
  assert.throws(fn, (e: unknown) => e instanceof HttpError && e.status === status && e.code === code);
}

// --- validateDay ---

test('validateDay accepts today', () => {
  assert.doesNotThrow(() => validateDay('20261102', NOW));
});

// 43차: 업로더에서 날짜를 골라 지난 자료를 다시 올린다 — 14일 전까지. 앞쪽 1일은 PC 시계 차이 여유(업로더 날짜 칸은 오늘까지만).
test('validateDay accepts 14 days back and 1 day ahead', () => {
  assert.doesNotThrow(() => validateDay('20261019', NOW));
  assert.doesNotThrow(() => validateDay('20261026', NOW));
  assert.doesNotThrow(() => validateDay('20261103', NOW));
});

test('validateDay rejects more than 14 days back or future beyond the 1-day clock margin', () => {
  rejects(() => validateDay('20261018', NOW), 400, 'bad_request');
  rejects(() => validateDay('20261104', NOW), 400, 'bad_request');
});

test('isPastDay compares against today in UTC+3', () => {
  assert.equal(isPastDay('20261101', NOW), true);
  assert.equal(isPastDay('20261102', NOW), false);
  assert.equal(isPastDay('20261103', NOW), false);
  // 2026-11-01T21:00Z = 리야드 11/2 00:00 — 11/1은 이미 지난날
  assert.equal(isPastDay('20261101', new Date('2026-11-01T21:00:00Z')), true);
  assert.equal(isPastDay('20261101', new Date('2026-11-01T20:59:59Z')), false);
});

test('validateDay rejects non-real dates', () => {
  rejects(() => validateDay('20261302', NOW), 400, 'bad_request'); // 13월
  rejects(() => validateDay('20260230', NOW), 400, 'bad_request'); // 2월 30일
});

test('validateDay rejects malformed shape', () => {
  rejects(() => validateDay('2026110', NOW), 400, 'bad_request'); // 7자리
  rejects(() => validateDay('202611022', NOW), 400, 'bad_request'); // 9자리
  rejects(() => validateDay('2026-11-02', NOW), 400, 'bad_request');
});

test('validateDay rejects non-string input instead of throwing TypeError', () => {
  rejects(() => validateDay(20261102 as unknown as string, NOW), 400, 'bad_request');
  rejects(() => validateDay(['20261102'] as unknown as string, NOW), 400, 'bad_request');
  rejects(() => validateDay(null as unknown as string, NOW), 400, 'bad_request');
});

// --- validateRel ---

test('validateRel accepts known kinds', () => {
  assert.doesNotThrow(() => validateRel('DB/etc.db', rules, DAY));
  assert.doesNotThrow(() => validateRel('GPSLog/20261031bbaebae123/GPS2026103107.txt', rules, DAY));
  assert.doesNotThrow(() => validateRel('rst/RY_02_338_3_배준호.txt.rst', rules, DAY));
});

test('validateRel rejects traversal', () => {
  for (const rel of ['../x', 'DB/../x', '/DB/etc.db', 'DB\\etc.db', 'DB/./etc.db']) {
    rejects(() => validateRel(rel, rules, DAY), 400, 'bad_request');
  }
});

test('validateRel rejects unknown kind and extension', () => {
  rejects(() => validateRel('Other/a.db', rules, DAY), 400, 'bad_request');
  rejects(() => validateRel('DB/a.exe', rules, DAY), 400, 'bad_request');
});

test('validateRel rejects reserved names', () => {
  rejects(() => validateRel('DB/link_md5.txt', rules, DAY), 400, 'bad_request');
  rejects(() => validateRel('rst/_manifest.json', rules, DAY), 400, 'bad_request');
});

test('validateRel rejects depth over 3 and control characters', () => {
  rejects(() => validateRel('DB/a/b/etc.db', rules, DAY), 400, 'bad_request');
  rejects(() => validateRel('DB/\x01etc.db', rules, DAY), 400, 'bad_request');
});

test('validateRel rejects trailing dot or trailing space in a segment', () => {
  // Win32는 경로 구성요소의 끝 점·끝 공백을 잘라낸다('.. ' → '..') — 디스크에 쓰기 전에 막는다.
  rejects(() => validateRel('GPSLog/.. /x.txt', rules, DAY), 400, 'bad_request');
  rejects(() => validateRel('GPSLog/a. /x.txt', rules, DAY), 400, 'bad_request');
  rejects(() => validateRel('GPSLog/foo./x.txt', rules, DAY), 400, 'bad_request');
});

test('validateRel enforces the per-kind rel_patterns for the given day', () => {
  for (const rel of [
    'DB/etc.db',
    'GPSLog/20261031/GPS2026103107.txt',
    'Log/20261031_a.gwl',
    'Link/20261031_a.link',
    'rst/a.RST',
    'rst/a.Txt',
  ]) {
    assert.doesNotThrow(() => validateRel(rel, rules, DAY), rel);
  }
  for (const rel of [
    'DB/other.db', // DB는 etc.db 하나뿐
    'GPSLog/20261030x/GPS.txt', // 다른 날짜 폴더
    'GPSLog/GPS.txt', // 날짜 폴더 없음
    'Log/20261030_a.gwl',
    'Log/sub/20261031_a.gwl',
    'Link/20261031.link', // '_' 없음
    'rst/sub/a.rst',
  ]) {
    rejects(() => validateRel(rel, rules, DAY), 400, 'bad_request');
  }
});

test('validateRel accepts real ROMIO and rst names and rejects stray files in a GPSLog folder', () => {
  for (const rel of [
    'GPSLog/20261031bbaebae123/GPS2026103107.txt',
    'Log/20261031_bbaebae123.gwl',
    'Log/20261031_bbaebae123_2.gwl',
    'Link/20261031_bbaebae123.link',
    'DB/etc.db',
    'rst/RY_02_338_3_배준호.txt.rst',
    'rst/RY_02_338_3_배준호(완).txt',
  ]) {
    assert.doesNotThrow(() => validateRel(rel, rules, '20261031'), rel);
  }
  for (const rel of ['GPSLog/20261031x/other.txt', 'GPSLog/20261031x/GPS2026103007.txt', 'GPSLog/20261031-x/GPS2026103107.txt']) {
    rejects(() => validateRel(rel, rules, '20261031'), 400, 'bad_request');
  }
});

test('validateRel accepts every file of a real ROMIO day (20260915 sample)', () => {
  const day = '20260915';
  const rels = [
    'DB/etc.db',
    'Log/20260915_bbaebae123.gwl',
    'Link/20260915_bbaebae123.link',
    ...[7, 8, 9, 10, 11, 12, 13, 14].map((h) => `GPSLog/20260915bbaebae123/GPS20260915${String(h).padStart(2, '0')}.txt`),
  ];
  for (const rel of rels) assert.doesNotThrow(() => validateRel(rel, rules, day), rel);
});

test('rel_patterns match case-insensitively', () => {
  assert.doesNotThrow(() => validateRel('DB/ETC.DB', rules, DAY));
  assert.doesNotThrow(() => validateRel('GPSLog/20261031AB/gps2026103107.TXT', rules, DAY));
});

test('a segment of 120 non-BMP code points passes, 121 fails (code points, not UTF-16 units)', () => {
  assert.equal(validSegment('\u{1F600}'.repeat(120)), true);
  assert.equal(validSegment('\u{1F600}'.repeat(121)), false);
});

test('validateRel escapes the day before building the pattern', () => {
  // validateDay를 거친 day는 숫자뿐이지만, 정규식 메타문자가 와도 그대로 글자로만 비교해야 한다.
  rejects(() => validateRel('Log/20261031_a.gwl', rules, '2026103.'), 400, 'bad_request');
});

test('validateRel rejects Windows device names, leading whitespace and format characters', () => {
  for (const rel of ['GPSLog/CON/x.txt', 'GPSLog/20261031/nul.txt', 'rst/Com1.rst', 'rst/lpt9.a.txt', 'rst/ a.rst', 'rst/a\u202e.rst', 'rst/\u200ba.rst']) {
    rejects(() => validateRel(rel, rules, DAY), 400, 'bad_request');
  }
});

test('validSegment accepts ordinary names including Korean', () => {
  assert.equal(validSegment('배준호'), true);
  assert.equal(validSegment('console'), true); // 장치 이름으로 "시작"만 하는 건 괜찮다
  assert.equal(validSegment('CON'), false);
  assert.equal(validSegment('aux.txt'), false);
});

test('validateRel rejects prototype-chain property names as kind', () => {
  // `in`은 프로토타입 체인까지 봐서 'constructor'·'__proto__'가 통과할 수 있었다 (Object.hasOwn으로 수정).
  rejects(() => validateRel('constructor/x.db', rules, DAY), 400, 'bad_request');
  rejects(() => validateRel('__proto__/x.db', rules, DAY), 400, 'bad_request');
});

test('validateRel rejects non-string input instead of throwing TypeError', () => {
  rejects(() => validateRel(123 as unknown as string, rules, DAY), 400, 'bad_request');
  rejects(() => validateRel(['DB/etc.db'] as unknown as string, rules, DAY), 400, 'bad_request');
  rejects(() => validateRel(null as unknown as string, rules, DAY), 400, 'bad_request');
});

// --- validateFile ---

test('validateFile rejects zero size', () => {
  rejects(() => validateFile({ rel: 'DB/etc.db', size: 0, md5: '0'.repeat(32) }, rules), 400, 'bad_request');
});

test('validateFile rejects over max_file_bytes with 413', () => {
  rejects(
    () => validateFile({ rel: 'DB/etc.db', size: rules.max_file_bytes + 1, md5: '0'.repeat(32) }, rules),
    413,
    'too_large',
  );
});

test('validateFile accepts max_file_bytes exactly', () => {
  assert.doesNotThrow(() =>
    validateFile({ rel: 'DB/etc.db', size: rules.max_file_bytes, md5: '0'.repeat(32) }, rules),
  );
});

test('validateFile rejects malformed md5', () => {
  rejects(
    () => validateFile({ rel: 'DB/etc.db', size: 1, md5: '0'.repeat(31) }, rules),
    400,
    'bad_request',
  ); // 길이 틀림
  rejects(
    () => validateFile({ rel: 'DB/etc.db', size: 1, md5: 'A'.repeat(32) }, rules),
    400,
    'bad_request',
  ); // 대문자
});

test('validateFile rejects non-string md5 instead of letting RegExp#test coerce it', () => {
  // RegExp#test(arr)는 arr를 String()으로 바꿔 검사한다 — 배열로 허용목록을 우회할 수 있던 S5 구멍.
  rejects(
    () => validateFile({ rel: 'DB/etc.db', size: 1, md5: ['0'.repeat(32)] as unknown as string }, rules),
    400,
    'bad_request',
  );
  rejects(
    () => validateFile({ rel: 'DB/etc.db', size: 1, md5: 123 as unknown as string }, rules),
    400,
    'bad_request',
  );
  rejects(
    () => validateFile({ rel: 'DB/etc.db', size: 1, md5: null as unknown as string }, rules),
    400,
    'bad_request',
  );
});

// --- validateFileCount ---

test('validateFileCount accepts up to max_files_per_day', () => {
  assert.doesNotThrow(() => validateFileCount(rules.max_files_per_day, rules));
});

test('validateFileCount rejects over max_files_per_day', () => {
  rejects(() => validateFileCount(rules.max_files_per_day + 1, rules), 400, 'bad_request');
});

test('validateFileCount rejects non-integer counts instead of passing them through', () => {
  rejects(() => validateFileCount(NaN, rules), 400, 'bad_request');
  rejects(() => validateFileCount(undefined as unknown as number, rules), 400, 'bad_request');
  rejects(() => validateFileCount(-1, rules), 400, 'bad_request');
});
