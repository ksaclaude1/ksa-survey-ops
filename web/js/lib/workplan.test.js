import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kindOfCell, parseSchedule, pickSheet, matchNames, scheduleRows, scheduleRev, daysByName, scheduleSummary } from './workplan.js';
import { readXlsx } from './xlsx.js';
import { assignByWeeks } from './assignweeks.js';
import { planWeeks } from './weeks.js';
import { jeddahXlsx } from './xlsxmake.helper.js';

test('kindOfCell: 주요도로·메인도로 = main, 골목길 = alley, 그 밖·빈 칸 = 쉼', () => {
  assert.deepEqual(['주요도로', ' 주요 도로 ', '메인도로', '골목길', '제다도착', '출발준비', '', null, 46339].map(kindOfCell), ['main', 'main', 'main', 'alley', null, null, null, null, null]);
});

test('진짜 xlsx(제다 모양) → 시트 고르기 · 사람 9명 · 아래 인원·명단 줄은 무시', async () => {
  const sheets = await readXlsx(await jeddahXlsx());
  assert.equal(pickSheet(sheets, '제다'), 1);
  assert.equal(pickSheet(sheets, '리야드'), 1); // 이름이 안 맞으면 날짜 7칸 이상인 첫 시트
  const { days, people, dupNames } = parseSchedule(sheets[1].rows);
  assert.equal(days.length, 32);
  assert.equal(days[0], '2026-11-13');
  assert.equal(days.at(-1), '2026-12-14');
  assert.deepEqual(people.map((p) => p.name), ['맹수영', '최호진', '정범구', '이광수', '김봉근', '배준호', '우스만', '말릭1', '말릭2']);
  assert.deepEqual(dupNames, []);
  const m = people[0];
  assert.equal(m.alley.length, 0);
  assert.ok(m.main.length > 15);
  assert.ok(!m.main.includes('2026-11-13') && !m.main.includes('2026-11-14')); // 제다도착 · 주말(토)
  const j = people[2];
  assert.equal(j.main.length, 0);
  assert.equal(j.alley[0], '2026-11-24'); // 한국출발 칸은 쉼
});

test('parseSchedule: 일하는 날이 없는 줄·이름 빈 줄은 건너뛰고, 같은 이름 두 줄은 첫 줄만 · CSV 글 일련번호도 날짜', () => {
  const rows = [
    ['', '46339', 46340, '2026-11-15', 'x'],
    ['', '주요도로'],
    ['메모', '휴가', '', ''],
    ['가  나', '골목길', '주요도로'],
    ['가 나', '주요도로'],
    [],
    ['인원', '골목길'],
  ];
  const { days, people, dupNames } = parseSchedule(rows);
  assert.deepEqual(days, ['2026-11-13', '2026-11-14', '2026-11-15']);
  assert.deepEqual(people, [{ name: '가 나', row: 3, main: ['2026-11-14'], alley: ['2026-11-13'] }]);
  assert.deepEqual(dupNames, ['가 나']);
});

test('matchNames: 공백 정리 후 글자 그대로 — 없는 이름은 unknown(만들지 않음)', () => {
  const people = [{ name: '맹수영', main: ['2026-11-17'], alley: [] }, { name: '말릭1', main: [], alley: ['2026-11-17'] }];
  const { matched, unknown } = matchNames(people, [' 맹수영 ', '최호진']);
  assert.deepEqual(matched.map((p) => p.name), [' 맹수영 ']);
  assert.deepEqual(unknown, ['말릭1']);
});

test('scheduleRows · scheduleRev(순서 무관) · daysByName · scheduleSummary', () => {
  const rows = scheduleRows([{ name: '나', main: ['2026-11-18'], alley: ['2026-11-17'] }, { name: '가', main: [], alley: ['2026-11-19'] }]);
  assert.deepEqual(rows, [
    { name: '가', day: '2026-11-19', kind: 'alley' },
    { name: '나', day: '2026-11-17', kind: 'alley' },
    { name: '나', day: '2026-11-18', kind: 'main' },
  ]);
  assert.match(scheduleRev(rows), /^[0-9a-f]{8}$/);
  assert.equal(scheduleRev([...rows].reverse()), scheduleRev(rows));
  assert.notEqual(scheduleRev(rows.slice(1)), scheduleRev(rows));
  assert.deepEqual(daysByName(rows).get('나'), { main: ['2026-11-18'], alley: ['2026-11-17'] });
  assert.deepEqual(scheduleSummary(rows), { people: 2, main: 1, alley: 2, from: '2026-11-17', to: '2026-11-19' });
});

test('planWeeks days: 계획표 날 — 제외 요일과는 상관없이, 기간 밖·휴무 요일(일·월)·막힌 날(지정 휴무일)은 뺀다(12-18)', () => {
  // 2026-11-15 = 일, 11-16 = 월(휴무), 11-17 = 화
  const w = planWeeks('2026-11-15', '2026-11-30', [
    { name: 'a', days: ['2026-11-14', '2026-11-15', '2026-11-17', '2026-11-24'], exclude_weekdays: [2], blocked_days: ['2026-11-17'] },
    { name: 'b', from: '2026-11-17', to: '2026-11-18' },
  ]);
  assert.deepEqual(w.map((x) => [x.start, x.end, x.dates.a, x.dates.b]), [
    // 11-15(일)은 휴무 요일, 11-17은 막힌 날(지정 휴무일) — 계획표 날이어도 쉰다. 11-17(화)은 제외 요일이지만 계획표가 대신이라 그건 안 본다
    ['2026-11-17', '2026-11-21', [], ['2026-11-17', '2026-11-18']],
    ['2026-11-24', '2026-11-28', ['2026-11-24'], []],
  ]);
});

test('assignByWeeks + 계획표 날: 메인도로 날만 있는 사람은 골목길 몫 0 · 중간에 온 사람은 근무일 비례로 적게', async () => {
  const sheets = await readXlsx(await jeddahXlsx());
  const { people } = parseSchedule(sheets[1].rows);
  const units = Array.from({ length: 60 }, (_, i) => ({ bid: `B${String(i).padStart(2, '0')}`, length_m: 1000, polygon: [[[46 + (i % 10) * 0.01, 24 + Math.floor(i / 10) * 0.01], [46.005 + (i % 10) * 0.01, 24 + Math.floor(i / 10) * 0.01], [46.005 + (i % 10) * 0.01, 24.005 + Math.floor(i / 10) * 0.01]]] }));
  const ps = people.map((p) => ({ name: p.name, days: p.alley }));
  // 12-18: 휴무 요일은 계획표 날에서도 빠진다 — 이 샘플은 일·월 근무가 있어 휴무 요일 없음([])으로 계획표 그대로를 본다
  const res = assignByWeeks(units, ps, '2026-11-13', '2026-12-14', []);
  const total = (n) => res.weeks.flatMap((w) => w.people).filter((p) => p.name === n).reduce((s, p) => s + p.assigned_m, 0);
  const days = (n) => res.weeks.flatMap((w) => w.people).filter((p) => p.name === n).reduce((s, p) => s + p.days, 0);
  assert.equal(total('맹수영'), 0);
  assert.equal(res.shares['맹수영'], 0);
  assert.equal(days('최호진'), people[1].alley.length);
  assert.ok(people[2].alley.length < people[1].alley.length);
  assert.ok(res.shares['정범구'] < res.shares['최호진']);
  const ratio = res.shares['정범구'] / res.shares['최호진'];
  assert.ok(Math.abs(ratio - people[2].alley.length / people[1].alley.length) < 1e-9);
  assert.equal(res.items.length, 60);
  // 근무일 = 계획표 골목길 날 그대로(주마다 dates)
  assert.deepEqual(res.weeks.flatMap((w) => w.people.filter((p) => p.name === '최호진').flatMap((p) => p.dates)), people[1].alley);
  // 결정적 — 같은 입력이면 같은 결과
  assert.deepEqual(assignByWeeks(units, ps, '2026-11-13', '2026-12-14', []).items, res.items);
});
