// 11차 B: sheet_write.ts planCity = ci/sheet.py plan() — 같은 공유 벡터(tests/sheet_write_vector.json, pytest도 같은 파일).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planCity, round1, col, dateIso, NAME_ALIASES, type PlanRow } from '../sheet_write.ts';

type Case = { name: string; grid: string[][]; tab: string; rows: PlanRow[]; daily: [string, string, number][]; users: string[]; expect: { data: [string, string | number][]; warnings: string[] } };
const VECTOR = JSON.parse(readFileSync(new URL('../../../../tests/sheet_write_vector.json', import.meta.url), 'utf8')) as { aliases: Record<string, string>; cases: Case[] };

test('shared_vector_matches_python', () => {
  assert.deepEqual(NAME_ALIASES, VECTOR.aliases); // ci/sheet.py도 같은 값(pytest)
  assert.ok(VECTOR.cases.length >= 5);
  for (const c of VECTOR.cases) {
    const { data, warnings } = planCity(c.grid, c.tab, c.rows, c.daily, c.users);
    assert.deepEqual(data.map((p) => [p.range, p.v]), c.expect.data, c.name);
    assert.deepEqual(warnings, c.expect.warnings, c.name);
  }
});

test('round1_like_python_round', () => {
  // 파이썬 round(x, 1): 이진값이 정확히 반이면 짝수 쪽, 아니면 가까운 쪽
  for (const [x, want] of [[81.25, 81.2], [0.25, 0.2], [0.75, 0.8], [0.15, 0.1], [1.05, 1.1], [4.45, 4.5], [12.04, 12], [-0.25, -0.2], [3, 3]]) {
    assert.equal(round1(x), want, String(x));
  }
});

test('col_letters', () => {
  assert.deepEqual([0, 25, 26, 27, 701, 702].map(col), ['A', 'Z', 'AA', 'AB', 'ZZ', 'AAA']);
});

test('only_known_columns_and_protected_cells', () => {
  // 리야드 모양: 비고(H)·SQL 헬퍼(M)·표 아래 잔여 라벨(G6)은 계획에 절대 없다
  const c = VECTOR.cases.find((x) => x.name === 'riyadh_rows_and_daily')!;
  const { data } = planCity(c.grid, c.tab, c.rows, c.daily);
  assert.ok(data.every((p) => p.j !== 7 && p.j !== 12), JSON.stringify(data.filter((p) => p.j === 7 || p.j === 12)));
  assert.ok(!data.some((p) => p.i === 5 && p.kind.startsWith('bnd'))); // 새 바운더리 행은 잔여 줄(6행)을 건너뛰고 7행부터
});

test('date_iso_normalises_sheet_shapes', () => {
  assert.equal(dateIso('2026. 7. 3'), '2026-07-03');
  assert.equal(dateIso('2026-07-03'), '2026-07-03');
  assert.equal(dateIso('2026-11-04(수)'), '2026-11-04');
  assert.equal(dateIso('군사지역'), null);
});
