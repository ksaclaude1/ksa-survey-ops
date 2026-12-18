// rowWorkdays·defaultPeriod·formError·buildPreview(순수 함수)만 — openAssignDialog/mountAssignBar(DOM)는
// e2e(tests/e2e/smoke.mjs)에서 본다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rowWorkdays, defaultPeriod, defaultRows, formError, buildPreview, buildCombinedPreview, dashOfKind, mainDays, kindPeriod, dayList, blockedFor, pickMainDays, dayPattern, chosenMainDays, autoMainDays, mainParams, prevMainDays, NO_MAIN_DAYS, defaultAssignKind, assignBarParts, assignError, NO_MAIN_BOUNDARY, NO_ALLEY_BOUNDARY, NO_BOUNDARY, mergeRanges, gapDays, syncSpan, defaultRanges, assignParams, planOf, scheduleDaysFor, schedDays, schedRows, schedFormError, schedInclude, unsched } from './assign.js';

test('row_workdays_zero_when_to_empty', () => {
  assert.equal(rowWorkdays('2026-11-03', '', new Set()), 0);
});

test('row_workdays_zero_when_end_before_start', () => {
  assert.equal(rowWorkdays('2026-11-10', '2026-11-03', new Set()), 0);
});

// 리뷰 fix round 1: 종료일은 채워져 있는데 시작일을 지운 경우 — workdays()에 ''가 그대로 들어가면
// parseUTCDate가 Error('bad_date')를 던져서 화면이 멈췄다. 0을 바로 돌려줘야 한다.
test('row_workdays_zero_when_from_empty_but_to_filled', () => {
  assert.equal(rowWorkdays('', '2026-11-10', new Set()), 0);
});

test('row_workdays_excludes_weekdays', () => {
  // 2026-11-01(일)~2026-11-07(토) 7일 중 일·월 빼면 5일.
  assert.equal(rowWorkdays('2026-11-01', '2026-11-07', new Set([0, 1])), 5);
});

test('default_period_uses_assign_defaults_when_present', () => {
  const dash = { today: '2026-11-03', assign_defaults: { people: [{ name: 'A', from: '2026-10-01', to: '2026-10-10', exclude_weekdays: [5, 6] }] } };
  assert.deepEqual(defaultPeriod(dash, 'A'), { from: '2026-10-01', to: '2026-10-10', exclude: new Set([5, 6]) });
});

test('default_period_falls_back_to_today_and_empty', () => {
  const dash = { today: '2026-11-03', assign_defaults: null };
  assert.deepEqual(defaultPeriod(dash, 'A'), { from: '2026-11-03', to: '', exclude: new Set() }); // 12-18: 휴무 요일은 exclude에 안 담는다
});

// Task 20b: assign_defaults에 없으면 도시 조사기간이 다음 우선순위 — 시작은 max(오늘, period_from).
test('default_period_uses_city_period_when_no_assign_defaults', () => {
  const dash = { today: '2026-11-03', assign_defaults: null, period_from: '2026-11-10', period_to: '2026-12-20' };
  assert.deepEqual(defaultPeriod(dash, 'A'), { from: '2026-11-10', to: '2026-12-20', exclude: new Set() });
});

test('default_period_city_period_start_clamped_to_today_when_already_started', () => {
  const dash = { today: '2026-11-15', assign_defaults: null, period_from: '2026-11-10', period_to: '2026-12-20' };
  assert.deepEqual(defaultPeriod(dash, 'A'), { from: '2026-11-15', to: '2026-12-20', exclude: new Set() });
});

test('default_period_assign_defaults_wins_over_city_period', () => {
  const dash = {
    today: '2026-11-03',
    assign_defaults: { people: [{ name: 'A', from: '2026-10-01', to: '2026-10-10', exclude_weekdays: [5, 6] }] },
    period_from: '2026-11-10',
    period_to: '2026-12-20',
  };
  assert.deepEqual(defaultPeriod(dash, 'A'), { from: '2026-10-01', to: '2026-10-10', exclude: new Set([5, 6]) });
});

function row(name, include, from, to, exclude = new Set()) {
  return { name, include, from, to, exclude };
}

test('form_error_no_included_people', () => {
  assert.equal(formError([row('A', false, '2026-11-03', '2026-11-10')], 1), '배분할 사람을 고르세요');
});

test('form_error_end_before_start_including_empty_to', () => {
  assert.equal(formError([row('A', true, '2026-11-03', '')], 1), '종료일이 시작일보다 앞입니다');
  assert.equal(formError([row('A', true, '2026-11-10', '2026-11-03')], 1), '종료일이 시작일보다 앞입니다');
});

// 리뷰 fix round 1: 종료일은 채워진 채로 시작일만 지운 경우 — 옛 "종료<시작"(r.from > r.to) 체크는
// ''가 문자열 비교에서 뭐보다도 "작아서" 안 걸렸다(그래서 뒤로 새서 rowWorkdays가 ''를 받아 멈췄다).
// 전용 문구로 먼저 막는다.
test('form_error_empty_from_with_filled_to', () => {
  assert.equal(formError([row('A', true, '', '2026-11-10')], 1), '시작일을 넣으세요');
});

test('form_error_zero_workdays_from_exclusion', () => {
  // 하루짜리 기간인데 그 요일을 제외해서 근무일 0.
  const r = row('A', true, '2026-11-01', '2026-11-01', new Set([0])); // 2026-11-01은 일요일
  assert.equal(formError([r], 1), '근무일이 없습니다(제외 요일 확인)');
});

test('form_error_no_target_boundaries', () => {
  const r = row('A', true, '2026-11-01', '2026-11-10');
  assert.equal(formError([r], 0), '진행예정 바운더리가 없습니다');
});

test('form_error_null_when_ok', () => {
  const r = row('A', true, '2026-11-01', '2026-11-10');
  assert.equal(formError([r], 1), null);
});

// Task 20b: 사람 기간이 도시 조사기간 밖이면 전용 문구(근무일 체크보다 먼저 걸린다).
test('form_error_outside_city_period', () => {
  const cityPeriod = { from: '2026-11-10', to: '2026-12-20' };
  const r = row('A', true, '2026-11-01', '2026-11-05'); // 도시 기간 시작보다 앞
  assert.equal(formError([r], 1, cityPeriod), '조사기간(11/10~12/20) 밖입니다');
});

test('form_error_within_city_period_ok', () => {
  const cityPeriod = { from: '2026-11-10', to: '2026-12-20' };
  const r = row('A', true, '2026-11-15', '2026-11-20');
  assert.equal(formError([r], 1, cityPeriod), null);
});

test('form_error_no_city_period_skips_the_check', () => {
  const r = row('A', true, '2026-01-01', '2026-01-10'); // 도시 조사기간 미설정이면 어떤 기간도 통과
  assert.equal(formError([r], 1), null);
});

const sq = (x) => [[[x, 0], [x + 0.001, 0], [x + 0.001, 0.001], [x, 0.001], [x, 0]]];

// 2026-12-01(화)~12-10(목), 제외 없음: 1주차 12/1~12/5, 2주차 12/8~12/10.
test('build_preview_assigns_weeks_for_both_kinds_and_keeps_other_kind', () => {
  const full = {
    boundaries: [
      { bid: 'A1', kind: 'alley', length_m: 1000, status: '진행예정', polygon: sq(0) },
      { bid: 'A2', kind: 'alley', length_m: 1000, status: '진행예정', polygon: sq(0.001) },
      { bid: 'M1', kind: 'main', length_m: 500, status: '진행예정', polygon: sq(0) },
      { bid: 'M2', kind: 'main', length_m: 500, status: '진행예정', polygon: sq(0.001) },
      { bid: 'A3', kind: 'alley', length_m: 9999, status: '진행중', assignee: 'C', done_m: 0, polygon: sq(0.002) }, // 대상 아님
    ],
  };
  const rows = [row('A', true, '2026-12-01', '2026-12-10')];
  for (const kind of ['alley', 'main']) {
    const res = buildPreview(dashOfKind(full, kind), rows);
    const prefix = kind === 'main' ? 'M' : 'A';
    assert.deepEqual(res.items.map((it) => it.bid).sort(), [`${prefix}1`, `${prefix}2`]); // 다른 종류·진행중은 안 섞임
    for (const it of res.items) {
      assert.equal(it.name, 'A');
      assert.ok(Number.isInteger(it.week) && it.week >= 1);
    }
    assert.deepEqual(res.weeks.map((w) => [w.week, w.start, w.end]), [[1, '2026-12-01', '2026-12-05'], [2, '2026-12-08', '2026-12-10']]);
    assert.equal(res.total_m, kind === 'main' ? 1000 : 2000);
  }
});

test('build_preview_dup_name_message', () => {
  const dash = { boundaries: [{ bid: 'B1', length_m: 100, status: '진행예정', polygon: sq(0) }] };
  const rows = [row('A', true, '2026-12-01', '2026-12-05'), row('A', true, '2026-12-01', '2026-12-05')];
  assert.deepEqual(buildPreview(dash, rows), { error: '같은 이름이 두 번 있습니다' });
});

test('build_preview_no_tue_to_sat_message', () => {
  // 2026-12-06(일)~12-07(월) — 제외 요일이 없어도 주차는 화~토라 근무일 0
  const dash = { boundaries: [{ bid: 'B1', length_m: 100, status: '진행예정', polygon: sq(0) }] };
  assert.deepEqual(buildPreview(dash, [row('A', true, '2026-12-06', '2026-12-07')]), {
    error: '근무일이 하루도 없습니다 — 기간·제외 요일을 확인하세요',
  });
});

test('build_preview_unit_without_polygon_still_assigned', () => {
  const dash = {
    boundaries: [
      { bid: 'B1', length_m: 1000, status: '진행예정', polygon: sq(0) },
      { bid: 'NP', length_m: 300, status: '진행예정', polygon: [] },
      { bid: 'NQ', length_m: 200, status: '진행예정' }, // polygon 키 자체가 없음
    ],
  };
  const rows = [row('A', true, '2026-12-01', '2026-12-10'), row('B', true, '2026-12-01', '2026-12-10')];
  const { items, weeks } = buildPreview(dash, rows);
  assert.equal(items.length, 3);
  const last = weeks.at(-1);
  const lastP = last.people.at(-1);
  for (const bid of ['NP', 'NQ']) assert.deepEqual(items.find((it) => it.bid === bid), { bid, name: lastP.name, week: last.week });
  // 표 합계에도 반영
  const sum = weeks.reduce((s, w) => s + w.assigned_m, 0);
  assert.equal(sum, 1500);
  assert.equal(weeks.reduce((s, w) => s + w.people.reduce((t, p) => t + p.count, 0), 0), 3);
});

// 리뷰 1차 (a): 폼 "N일"은 화~토 주차와 같아야 한다 — 제외를 다 풀어도 일·월은 빠진다.
test('row_workdays_always_skips_sun_mon', () => {
  assert.equal(rowWorkdays('2026-12-01', '2026-12-10', new Set()), 8); // 12/1(화)~12/10(목): 5 + 3
});

test('form_error_period_with_only_sun_mon', () => {
  // 12/6(일)~12/7(월) — 제외 요일이 없어도 근무일 0 → 조용히 빠지지 않고 폼 오류
  const rows = [row('A', true, '2026-12-01', '2026-12-05'), row('B', true, '2026-12-06', '2026-12-07')];
  assert.equal(formError(rows, 1), '근무일이 없습니다(제외 요일 확인)');
});

test('build_preview_counts_units_without_polygon', () => {
  const dash = { boundaries: [{ bid: 'B1', length_m: 100, status: '진행예정', polygon: sq(0) }, { bid: 'NP', length_m: 50, status: '진행예정', polygon: [] }] };
  assert.equal(buildPreview(dash, [row('A', true, '2026-12-01', '2026-12-05')]).noPolyCount, 1);
  assert.equal(buildPreview({ boundaries: [dash.boundaries[0]] }, [row('A', true, '2026-12-01', '2026-12-05')]).noPolyCount, 0);
});

// 종류별 기간 + 겹치면 메인도로 우선(사용자 2026-11-04).
const KIND_FULL = {
  today: '2026-11-03',
  surveyors: ['A', 'B'],
  period_from: '2026-12-01', period_to: '2026-12-12',
  main_period_from: '2026-12-01', main_period_to: '2026-12-05',
  assign_defaults: null,
  // 메인도로 마지막 run: A만 12/1(화)~12/5(토), 목요일(4) 쉼 → 메인 근무 12/1·2·4·5
  last_assign: { main: { people: [{ name: 'A', from: '2026-12-01', to: '2026-12-05', exclude_weekdays: [0, 1, 4] }] }, alley: null },
  boundaries: [
    { bid: 'A1', kind: 'alley', length_m: 1000, status: '진행예정', polygon: sq(0) },
    { bid: 'A2', kind: 'alley', length_m: 1000, status: '진행예정', polygon: sq(0.001) },
    { bid: 'M-1', kind: 'main', length_m: 500, status: '진행예정', polygon: sq(0) },
  ],
};

// 13차: 조사기간은 도시 하나 — 메인도로·골목길 둘 다 period_*(main_period_*는 안 씀).
test('kind_period_is_city_period_for_both_kinds', () => {
  const both = { from: '2026-12-01', to: '2026-12-12', label: '조사기간' };
  assert.deepEqual(kindPeriod(dashOfKind(KIND_FULL, 'main')), both);
  assert.deepEqual(kindPeriod(dashOfKind(KIND_FULL, 'alley')), both);
  assert.equal(kindPeriod({ kind: 'main', main_period_from: '2026-12-01', main_period_to: '2026-12-05' }), null);
  // 기본 기간도 도시 기간, 지난 배분은 그 종류 것만(메인 run의 A 값이 골목길 기본값이 되지 않음)
  assert.deepEqual(defaultPeriod(dashOfKind(KIND_FULL, 'main'), 'B').to, '2026-12-12');
  assert.deepEqual(defaultPeriod(dashOfKind(KIND_FULL, 'alley'), 'A').to, '2026-12-12');
  assert.equal(defaultPeriod(dashOfKind(KIND_FULL, 'main'), 'A').exclude.has(4), true);
  const r = { name: 'B', include: true, from: '2026-12-01', to: '2026-12-15', exclude: new Set() };
  assert.equal(formError([r], 1, kindPeriod(dashOfKind(KIND_FULL, 'main'))), '조사기간(12/01~12/12) 밖입니다');
});

test('main_days_only_for_alley_and_people_in_main_run', () => {
  const alley = dashOfKind(KIND_FULL, 'alley');
  assert.deepEqual(mainDays(alley, 'A'), ['2026-12-01', '2026-12-02', '2026-12-04', '2026-12-05']);
  assert.deepEqual(mainDays(alley, 'B'), []);
  assert.deepEqual(mainDays(dashOfKind(KIND_FULL, 'main'), 'A'), []); // 메인 대화상자는 골목길에 안 막힘
  assert.deepEqual(mainDays({ ...alley, last_assign: { main: null, alley: null } }, 'A'), []);
  assert.deepEqual(mainDays({ ...alley, last_assign: { main: { people: [{ name: 'A', from: 'x', to: 'y' }] } } }, 'A'), []);
  // 폼의 N일: 12/1~12/12 화~토 = 10일, 메인 4일 빼고 6일(골목 제외요일이 메인 날을 이미 뺐으면 두 번 빼지 않음)
  assert.equal(rowWorkdays('2026-12-01', '2026-12-12', new Set(), mainDays(alley, 'A')), 6);
  assert.equal(rowWorkdays('2026-12-01', '2026-12-12', new Set([2]), mainDays(alley, 'A')), 5); // 화(12/1·12/8) 쉼 → 8 − 3
  const [rowA] = defaultRows(alley);
  assert.equal(formError([{ ...rowA, from: '2026-12-01', to: '2026-12-02' }], 2, null), '근무일이 없습니다(제외 요일 확인)'); // 둘 다 메인 날
  assert.equal(formError([{ ...rowA, from: '2026-12-02', to: '2026-12-03' }], 2, null), null); // 12/3(목)은 남음
});

test('build_preview_alley_subtracts_main_days_only_for_main_people', () => {
  const alley = dashOfKind(KIND_FULL, 'alley');
  const rows = defaultRows(alley).map((r) => ({ ...r, from: '2026-12-01', to: '2026-12-12' }));
  const res = buildPreview(alley, rows);
  const days = res.weeks.map((w) => Object.fromEntries(w.people.map((p) => [p.name, p.days])));
  assert.deepEqual(days, [{ A: 1, B: 5 }, { A: 5, B: 5 }]); // 1주차 A는 목요일(12/3)만
  // 메인도로 배분은 막힘 없음
  const main = dashOfKind(KIND_FULL, 'main');
  const mres = buildPreview(main, defaultRows(main).map((r) => ({ ...r, from: '2026-12-01', to: '2026-12-05', exclude: new Set() })));
  assert.deepEqual(mres.weeks.map((w) => w.people.map((p) => p.days)), [[5, 5]]);
});

// ---- 13차: 메인도로+골목길 함께 배분 ----
const COMBO = {
  today: '2026-11-03',
  surveyors: ['A', 'B'],
  period_from: '2026-12-01', period_to: '2026-12-19',
  assign_defaults: null,
  last_assign: { main: null, alley: null },
  boundaries: [
    ...[0, 1, 2, 3, 4, 5].map((i) => ({ bid: `A${i}`, kind: 'alley', length_m: 2000, status: '진행예정', polygon: sq(i * 0.001) })),
    { bid: 'A-done', kind: 'alley', length_m: 9000, status: '완료', polygon: sq(0.01) },
    ...[0, 1].map((i) => ({ bid: `M${i}`, kind: 'main', length_m: 2000, status: '진행예정', polygon: sq(i * 0.001) })),
  ],
};

function noOverlap(res) {
  for (const [name, md] of res.mainDays) {
    const ad = new Set(res.alleyDays.get(name) ?? []);
    assert.deepEqual(md.filter((d) => ad.has(d)), [], `${name}: 메인·골목 같은 날`);
  }
}

// 19차: 관리자가 사람마다 메인도로 날을 고른다 — 메인은 그 날에만, 골목길은 나머지 날에.
const withMain = (rows, m) => rows.map((r) => ({ ...r, mainDays: new Set(m[r.name] ?? []) }));

test('combined_plan_no_person_date_overlap_and_both_kinds_assigned', () => {
  const rows = withMain(defaultRows(dashOfKind(COMBO, 'alley')), { A: ['2026-12-02', '2026-12-10', '2026-12-16'] }); // 둘 다 12/1~12/19, 제외 일·월
  const res = buildCombinedPreview(COMBO, rows);
  assert.equal(res.error, undefined);
  assert.deepEqual(res.main.items.map((it) => it.bid).sort(), ['M0', 'M1']);
  assert.ok(res.main.items.every((it) => it.name === 'A')); // 메인 날 없는 B는 골목길만
  assert.deepEqual(res.alley.items.map((it) => it.bid).sort(), ['A0', 'A1', 'A2', 'A3', 'A4', 'A5']);
  noOverlap(res);
  assert.deepEqual(res.mainDays.get('A'), ['2026-12-02', '2026-12-10', '2026-12-16']); // 고른 날 그대로
  assert.equal(res.mainDays.has('B'), false);
  // 메인 계획: A의 주별 근무일 = 그 주에 고른 메인 날 수(그 외 날은 막힘), B는 0일
  for (const w of res.main.weeks) {
    assert.equal(w.people.find((p) => p.name === 'B')?.days ?? 0, 0);
    assert.equal(w.people.find((p) => p.name === 'A')?.days ?? 0, res.mainDays.get('A').filter((d) => d >= w.start && d <= w.end).length, w.start);
  }
  // 미리보기 근무일 합(골목길) = 그 사람 근무일 − 고른 메인 날
  for (const name of ['A', 'B']) {
    const alleyDays = res.alley.weeks.flatMap((w) => w.people).filter((p) => p.name === name).reduce((s, p) => s + p.days, 0);
    assert.equal(alleyDays, 15 - (res.mainDays.get(name)?.length ?? 0));
  }
});

test('combined_alley_respects_period_and_exclude_days', () => {
  const rows = withMain(defaultRows(dashOfKind(COMBO, 'alley')), { A: ['2026-12-02', '2026-12-03', '2026-12-25'], B: ['2026-12-05'] })
    .map((r) => ({ ...r, exclude: new Set([0, 1, 3]) })); // 수 쉼 — 12/2(수)·기간 밖 12/25는 메인 날에서 빠진다
  const res = buildCombinedPreview(COMBO, rows);
  noOverlap(res);
  assert.deepEqual(res.mainDays.get('A'), ['2026-12-03']);
  for (const ds of [...res.mainDays.values(), ...res.alleyDays.values()]) {
    for (const d of ds) {
      assert.ok(d >= '2026-12-01' && d <= '2026-12-19', d);
      assert.ok(![0, 1, 3].includes(new Date(`${d}T00:00:00Z`).getUTCDay()), d);
    }
  }
  assert.deepEqual(dayList('2026-12-01', '2026-12-06', [3], ['2026-12-04']), ['2026-12-01', '2026-12-03', '2026-12-05']);
});

test('combined_warns_when_alley_cannot_fit', () => {
  const rows = [{ name: 'A', include: true, from: '2026-12-01', to: '2026-12-01', exclude: new Set([0, 1]), mainDays: new Set(['2026-12-01']) }]; // 하루뿐 → 메인
  assert.match(buildCombinedPreview(COMBO, rows).error, /골목길에 쓸 근무일이 남지 않습니다/);
});

// 리뷰 I1: '함께'에선 지난 메인도로 run(기간 전체)의 날이 폼을 막지 않는다 — 메인을 처음부터 다시 짜므로.
test('combined_mode_ignores_previous_main_run_blocked_days', () => {
  const dash = { ...COMBO, last_assign: { main: { people: [{ name: 'A', from: '2026-12-01', to: '2026-12-19', exclude_weekdays: [0, 1] }] }, alley: null } };
  assert.equal(blockedFor(dash, 'alley', 'A').length, 15); // 골목길만이면 그대로 막힘
  assert.deepEqual(blockedFor(dash, 'main', 'A'), []);
  assert.deepEqual(blockedFor(dash, 'both', 'A'), []);
  const rows = withMain(defaultRows(dashOfKind(dash, 'alley')), { A: ['2026-12-01'] }).map((r) => ({ ...r, blocked: blockedFor(dash, 'both', r.name) }));
  assert.equal(formError(rows, 8, kindPeriod(dash)), null);
  assert.equal(buildCombinedPreview(dash, rows).error, undefined);
});

// 리뷰 I2: 두 종류 주차 번호 = 가장 이른 시작일이 든 주부터 센 달력 주 — 1주차가 두 종류에서 같은 주.
test('combined_weeks_numbered_by_calendar_week', () => {
  // 메인 6km 한 칸 · 골목 12km, 한 사람 → 1주차(12/1~5)를 전부 메인으로 고름
  const dash = { ...COMBO, surveyors: ['A'], boundaries: [...COMBO.boundaries.filter((b) => b.kind === 'alley'), { bid: 'M0', kind: 'main', length_m: 6000, status: '진행예정', polygon: sq(0) }] };
  const res = buildCombinedPreview(dash, withMain(defaultRows(dashOfKind(dash, 'alley')), { A: dayList('2026-12-01', '2026-12-05') }));
  const tue = (d) => { const t = Date.parse(`${d}T00:00:00Z`); return t - ((new Date(t).getUTCDay() + 5) % 7) * 86400000; };
  for (const r of [res.main, res.alley]) {
    for (const w of r.weeks) assert.equal(w.week, 1 + (tue(w.start) - tue('2026-12-01')) / (7 * 86400000), w.start);
    const ws = new Set(r.weeks.map((w) => w.week));
    for (const it of r.items) assert.ok(ws.has(it.week), `${it.bid} ${it.week}`);
  }
  assert.equal(res.main.weeks[0].week, 1);
  assert.equal(res.alley.weeks[0].week, 2); // 골목길은 2주차부터(1주차 = 메인)
});

// 리뷰 I3: 진행 중 다시 배분 — 시작일이 지났으면 오늘부터, 메인 몫은 오늘 이후 날만.
test('rerun_in_running_period_starts_today_and_main_only_future', () => {
  const dash = { today: '2026-12-08', kind: 'alley', last_assign: { alley: { people: [{ name: 'A', from: '2026-12-01', to: '2026-12-19' }] } } };
  assert.equal(defaultPeriod(dash, 'A').from, '2026-12-08');
  assert.equal(defaultPeriod({ ...dash, today: '2026-12-20' }, 'A').from, '2026-12-01'); // 이미 끝난 기간은 그대로
  const res = buildCombinedPreview({ ...COMBO, today: '2026-12-08' }, [{ name: 'A', include: true, from: '2026-12-01', to: '2026-12-19', exclude: new Set([0, 1]), mainDays: new Set(['2026-12-02', '2026-12-09']) }]);
  assert.deepEqual(res.mainDays.get('A'), ['2026-12-09']); // 지난 12/2는 메인으로 못 씀
});

// 재리뷰 N1: 가장 이른 시작일이 일·월이면 그 주(화요일 기준)는 비어 빠진다 — 첫 실제 주가 1주차(한 종류 배분과 같은 번호).
test('combined_weeks_start_at_1_when_earliest_start_is_monday', () => {
  const dash = { ...COMBO, surveyors: ['A'], boundaries: [...COMBO.boundaries.filter((b) => b.kind === 'alley'), { bid: 'M0', kind: 'main', length_m: 6000, status: '진행예정', polygon: sq(0) }] };
  const rows = [{ name: 'A', include: true, from: '2026-11-30', to: '2026-12-19', exclude: new Set([0, 1]), blocked: [], mainDays: new Set(['2026-12-01']) }]; // 11/30 = 월
  const res = buildCombinedPreview(dash, rows);
  assert.equal(Math.min(...res.main.weeks.map((w) => w.week), ...res.alley.weeks.map((w) => w.week)), 1);
  assert.equal(res.main.weeks[0].start, '2026-12-01');
  assert.equal(res.main.weeks[0].week, 1);
  // 한 종류 배분과 같은 번호: 같은 주 시작일 → 같은 번호
  const single = buildPreview(dashOfKind(dash, 'alley'), rows);
  const num = new Map(single.weeks.map((w) => [w.start, w.week]));
  for (const w of res.alley.weeks) if (num.has(w.start)) assert.equal(w.week, num.get(w.start), w.start);
});

// 재리뷰 N2: 진행 중인 기간에 손으로 지난 시작일을 넣으면 막는다.
test('form_error_start_before_today_while_in_progress', () => {
  const r = row('A', true, '2026-12-01', '2026-12-19', new Set([0, 1]));
  assert.equal(formError([r], 1, null, '2026-12-08'), '시작일이 오늘보다 앞입니다');
  assert.equal(formError([r], 1, null, '2026-12-01'), null);
  assert.equal(formError([r], 1, null, '2026-12-20'), null); // 이미 끝난 기간은 막지 않음
  assert.equal(formError([r], 1), null);
});

// ---- 19차: 관리자가 고른 메인도로 날 ----
test('combined_error_when_nobody_has_main_days', () => {
  const rows = defaultRows(dashOfKind(COMBO, 'alley'));
  assert.equal(buildCombinedPreview(COMBO, rows).error, NO_MAIN_DAYS);
  // 지난 날만 골랐어도 없음과 같다
  assert.equal(buildCombinedPreview({ ...COMBO, today: '2026-12-10' }, withMain(rows.map((r) => ({ ...r, from: '2026-12-10' })), { A: ['2026-12-09'] })).error, NO_MAIN_DAYS);
});

test('chosen_main_days_filters_period_exclude_and_past', () => {
  const r = { from: '2026-12-01', to: '2026-12-12', exclude: new Set([3]), mainDays: new Set(['2026-11-28', '2026-12-01', '2026-12-02', '2026-12-05', '2026-12-07', '2026-12-08']) };
  assert.deepEqual(chosenMainDays(r, null), ['2026-12-01', '2026-12-05', '2026-12-08']); // 수(12/2)·월(12/7)·기간 밖 빠짐
  assert.deepEqual(chosenMainDays(r, '2026-12-05'), ['2026-12-05', '2026-12-08']);
  assert.deepEqual(chosenMainDays({ ...r, to: '' }, null), []);
});

test('pick_and_auto_main_days_spread_evenly', () => {
  const f = Array.from({ length: 15 }, (_, i) => `d${String(i).padStart(2, '0')}`);
  assert.deepEqual(pickMainDays(f, 3), ['d02', 'd07', 'd12']);
  assert.deepEqual(pickMainDays(f, 15), f);
  assert.deepEqual(pickMainDays(f, 0), []);
  // 메인 4km / 16km → 15일 중 4일, 기간 전체에 흩어짐
  const auto = autoMainDays(COMBO, { from: '2026-12-01', to: '2026-12-19', exclude: new Set([0, 1]) });
  assert.equal(auto.length, 4);
  assert.ok(auto[0] < '2026-12-05' && auto.at(-1) > '2026-12-15', auto.join());
});

test('combined_week_capacity_counts_only_allowed_days_every_third_day', () => {
  const all = dayList('2026-12-01', '2026-12-19', [0, 1]);
  const md = all.filter((_, i) => i % 3 === 0); // 3일마다 메인
  const res = buildCombinedPreview(COMBO, [{ name: 'A', include: true, from: '2026-12-01', to: '2026-12-19', exclude: new Set([0, 1]), mainDays: new Set(md) }]);
  noOverlap(res);
  for (const w of res.alley.weeks) {
    assert.equal(w.people[0].days, dayList(w.start, w.end, [0, 1]).filter((d) => !md.includes(d)).length, w.start);
  }
  for (const w of res.main.weeks) {
    assert.equal(w.people[0].days, md.filter((d) => d >= w.start && d <= w.end).length, w.start);
  }
});

test('main_params_round_trip_prefills_main_days', () => {
  const rows = withMain(defaultRows(dashOfKind(COMBO, 'alley')), { A: ['2026-12-02', '2026-12-10'] });
  const res = buildCombinedPreview(COMBO, rows);
  const mp = mainParams(rows, res.mainDays);
  assert.deepEqual(mp.people.map((p) => p.name), ['A']); // 메인 날 없는 사람은 메인 run에 없음
  assert.deepEqual(mp.people[0], { name: 'A', from: '2026-12-02', to: '2026-12-10', exclude_weekdays: [], main_days: ['2026-12-02', '2026-12-10'] }); // 12-18: 휴무 요일은 params에도 안 담는다
  // 다음에 열면(last_assign) 같은 날이 미리 골라져 있다 — 골목길 run params 우선, 없으면 메인 run
  const alleyParams = { people: [{ name: 'A', from: '2026-12-01', to: '2026-12-19', main_days: ['2026-12-02', '2026-12-10'] }, { name: 'B', from: '2026-12-01', to: '2026-12-19', main_days: [] }] };
  const next = { ...COMBO, last_assign: { main: mp, alley: alleyParams } };
  const pre = defaultRows(dashOfKind(next, 'alley'));
  assert.deepEqual([...pre.find((r) => r.name === 'A').mainDays], ['2026-12-02', '2026-12-10']);
  assert.deepEqual([...pre.find((r) => r.name === 'B').mainDays], []);
  assert.deepEqual(prevMainDays({ last_assign: { main: mp, alley: { people: [{ name: 'A' }] } } }, 'A'), ['2026-12-02', '2026-12-10']);
  // 나중에 골목길만 배분하면 메인 run의 main_days만 막는다(첫날~마지막날 사이 골목길 날은 안 막음)
  assert.deepEqual(mainDays(dashOfKind(next, 'alley'), 'A'), ['2026-12-02', '2026-12-10']);
});

test('day_pattern_per_week', () => {
  const base = Date.parse('2026-12-01T00:00:00Z');
  assert.equal(dayPattern(['2026-12-02', '2026-12-09'], ['2026-12-01', '2026-12-03', '2026-12-08'], base), '1주 골메골 · 2주 골메');
  assert.equal(dayPattern(undefined, undefined, base), '');
});

// 리뷰 M2: 함께 배분 뒤 '메인도로만' 배분이 있었으면(메인 run에 그 사람 · main_days 없음) 옛 선택을 채우지 않는다.
test('prev_main_days_ignores_stale_choice_after_main_only_run', () => {
  const alley = { people: [{ name: 'A', main_days: ['2026-12-02'] }, { name: 'B', main_days: ['2026-12-03'] }] };
  const dash = { last_assign: { main: { people: [{ name: 'A', from: '2026-12-01', to: '2026-12-19' }] }, alley } };
  assert.deepEqual(prevMainDays(dash, 'A'), []); // 메인도로만 run이 더 새로움
  assert.deepEqual(prevMainDays(dash, 'B'), ['2026-12-03']); // 메인 run에 없으면 골목 run
  assert.deepEqual(prevMainDays({ last_assign: { main: { people: [{ name: 'A', main_days: ['2026-12-04'] }] }, alley } }, 'A'), ['2026-12-04']);
});

test('defaultAssignKind: 미배정 진행예정이 있는 쪽(골목길 먼저), 없으면 바운더리가 있는 쪽', () => {
  const b = (kind, status = '진행예정', assignee = null) => ({ kind, status, assignee });
  assert.equal(defaultAssignKind([b('main'), b('alley')]), 'alley'); // 둘 다 → 대화상자가 함께로
  assert.equal(defaultAssignKind([b('main'), b('alley', '진행예정', '김')]), 'main');
  assert.equal(defaultAssignKind([b('main', '완료'), b(undefined)]), 'alley'); // kind 없음 = 골목길
  assert.equal(defaultAssignKind([b('main', '완료'), b('alley', '완료')]), 'alley');
  assert.equal(defaultAssignKind([b('main', '완료')]), 'main');
  assert.equal(defaultAssignKind([]), 'alley'); // 리뷰 M2: 바운더리 0개 = 대상 라디오 없음 → 골목길
});

// ---- 22차: 메인도로 바운더리가 없어도 함께 배분 — 메인 run은 건너뛰고 고른 메인도로 날은 골목길에서 비운다 ----
const ALLEY_ONLY = { ...COMBO, boundaries: COMBO.boundaries.filter((b) => b.kind === 'alley') };

test('no_main_city_combined_plans_alley_and_keeps_chosen_days_free', () => {
  const rows = withMain(defaultRows(dashOfKind(ALLEY_ONLY, 'alley')), { A: ['2026-12-02', '2026-12-10'] });
  assert.equal(assignError(ALLEY_ONLY, rows, 'both'), null);
  assert.equal(assignError(ALLEY_ONLY, defaultRows(dashOfKind(ALLEY_ONLY, 'alley')), 'both'), null); // 메인 날을 안 골라도 막지 않음
  const res = buildCombinedPreview(ALLEY_ONLY, rows);
  assert.equal(res.error, undefined);
  assert.deepEqual(res.main.items, []);
  assert.deepEqual(res.alley.items.map((it) => it.bid).sort(), ['A0', 'A1', 'A2', 'A3', 'A4', 'A5']);
  assert.deepEqual(res.mainDays.get('A'), ['2026-12-02', '2026-12-10']);
  assert.ok(!(res.alleyDays.get('A') ?? []).some((d) => d === '2026-12-02' || d === '2026-12-10'));
  assert.equal(res.alley.weeks[0].week, 1);
});

test('no_main_city_main_only_blocked_with_message', () => {
  const rows = defaultRows(dashOfKind(ALLEY_ONLY, 'alley'));
  assert.equal(assignError(ALLEY_ONLY, rows, 'main'), NO_MAIN_BOUNDARY);
  assert.equal(assignError(ALLEY_ONLY, rows, 'alley'), null);
  assert.equal(assignError({ ...ALLEY_ONLY, boundaries: [] }, rows, 'alley'), NO_BOUNDARY);
});

test('no_open_alley_combined_plans_main_on_chosen_days_only', () => {
  const dash = { ...COMBO, boundaries: COMBO.boundaries.map((b) => (b.kind === 'alley' ? { ...b, status: '완료' } : b)) };
  const rows = withMain(defaultRows(dashOfKind(dash, 'alley')), { A: ['2026-12-02', '2026-12-03'] });
  assert.equal(assignError(dash, defaultRows(dashOfKind(dash, 'alley')), 'both'), NO_MAIN_DAYS); // 메인은 날을 골라야
  assert.equal(assignError(dash, rows, 'both'), null);
  const res = buildCombinedPreview(dash, rows);
  assert.deepEqual(res.alley.items, []);
  assert.deepEqual(res.main.items.map((it) => it.bid).sort(), ['M0', 'M1']);
  assert.ok(res.main.items.every((it) => it.name === 'A'));
  assert.match(assignError(dash, rows, 'alley'), /골목길 진행예정 바운더리가 없습니다/);
});

// 22차 리뷰 I: 메인 0개로 '함께' 배분해 골목길 run에만 남은 main_days — 나중에 '골목길만'도 그 날을 막는다
test('alley_only_later_blocks_days_reserved_in_combined_without_main', () => {
  const rows = withMain(defaultRows(dashOfKind(ALLEY_ONLY, 'alley')), { A: ['2026-12-02', '2026-12-10'] });
  const res = buildCombinedPreview(ALLEY_ONLY, rows);
  const people = rows.map((r) => ({ name: r.name, from: r.from, to: r.to, exclude_weekdays: [...r.exclude], main_days: res.mainDays.get(r.name) ?? [] }));
  const dash = { ...ALLEY_ONLY, last_assign: { main: null, alley: { people } } };
  assert.deepEqual(blockedFor(dash, 'alley', 'A'), ['2026-12-02', '2026-12-10']);
  assert.deepEqual(blockedFor(dash, 'alley', 'B'), []);
  assert.deepEqual(mainDays(dashOfKind({ ...dash, last_assign: { main: null, alley: { people: [{ name: 'A', from: '2026-12-01', to: '2026-12-19' }] } } }, 'alley'), 'A'), []); // main_days 없는 옛 골목길 run은 안 막음
  const alley = buildPreview(dashOfKind(dash, 'alley'), defaultRows(dashOfKind(dash, 'alley')));
  assert.ok(alley.items.length);
  assert.equal(alley.weeks.flatMap((w) => w.people).filter((p) => p.name === 'A').reduce((s, p) => s + p.days, 0), 13);
});

test('no_alley_boundary_dedicated_message', () => {
  const dash = { ...COMBO, boundaries: COMBO.boundaries.filter((b) => b.kind === 'main') };
  assert.equal(assignError(dash, defaultRows(dashOfKind(dash, 'alley')), 'alley'), NO_ALLEY_BOUNDARY);
});

// 26차: 표 위 한 줄 — [저장 폴더 선택]은 list.js가 누구에게나, assign.js는 관리자 [구역 자동 배분](맨 앞)·토스트만 더한다.
test('assign_bar_parts_admin_surveyor_neither', () => {
  assert.deepEqual(assignBarParts({ is_admin: true, is_surveyor: false }, true, false), ['assign']);
  assert.deepEqual(assignBarParts({ is_admin: true }, true, true), ['assign', 'toast']);
  assert.deepEqual(assignBarParts({ is_admin: false, is_surveyor: true }, true, false), []); // 조사자 = 저장 폴더만
  assert.deepEqual(assignBarParts({ is_admin: false, is_surveyor: true }, true, true), ['toast']);
  assert.deepEqual(assignBarParts({ is_admin: false, is_surveyor: false }, true, false), []);
  assert.deepEqual(assignBarParts({ is_admin: true }, false, true), []); // 바운더리 표가 없으면 아무것도 안 붙임
});

// ---- 48차: 사람마다 근무 구간 여러 개 ----
const rrow = (name, ranges, exclude = new Set()) => syncSpan({ name, include: true, ranges, exclude });

test('b48_merge_ranges_sorts_merges_overlap_and_adjacent_drops_bad', () => {
  assert.deepEqual(mergeRanges([
    { from: '2026-12-15', to: '2026-12-20' }, { from: '2026-12-01', to: '2026-12-05' }, { from: '2026-12-04', to: '2026-12-08' },
    { from: '2026-12-09', to: '2026-12-10' }, { from: '', to: '2026-12-30' }, { from: '2026-12-25', to: '2026-12-24' },
  ]), [{ from: '2026-12-01', to: '2026-12-10' }, { from: '2026-12-15', to: '2026-12-20' }]);
  assert.deepEqual(gapDays([{ from: '2026-12-01', to: '2026-12-03' }, { from: '2026-12-06', to: '2026-12-07' }]), ['2026-12-04', '2026-12-05']);
  assert.deepEqual(gapDays(undefined), []);
  const r = rrow('A', [{ from: '2026-12-10', to: '2026-12-12' }, { from: '2026-12-01', to: '2026-12-03' }]);
  assert.deepEqual([r.from, r.to], ['2026-12-01', '2026-12-12']);
});

test('b48_form_error_per_range', () => {
  const cp = { from: '2026-12-01', to: '2026-12-31', label: '조사기간' };
  assert.equal(formError([rrow('A', [{ from: '2026-12-01', to: '2026-12-05' }, { from: '', to: '' }])], 1, cp), '시작일을 넣으세요');
  assert.equal(formError([rrow('A', [{ from: '2026-12-01', to: '2026-12-05' }, { from: '2026-12-10', to: '2026-12-08' }])], 1, cp), '종료일이 시작일보다 앞입니다');
  assert.equal(formError([rrow('A', [{ from: '2026-12-01', to: '2026-12-05' }, { from: '2026-12-28', to: '2027-01-05' }])], 1, cp), '조사기간(12/01~12/31) 밖입니다');
  // 두 구간 다 일·월뿐 → 근무일 0
  assert.equal(formError([rrow('A', [{ from: '2026-12-06', to: '2026-12-07' }, { from: '2026-12-13', to: '2026-12-14' }])], 1, cp), '근무일이 없습니다(제외 요일 확인)');
  assert.equal(formError([rrow('A', [{ from: '2026-12-01', to: '2026-12-05' }, { from: '2026-12-15', to: '2026-12-19' }])], 1, cp), null);
  // 리뷰 M6: 한 구간이 일·월뿐이면(다른 구간이 근무일을 채워도) 그 구간 번호로 알린다
  assert.equal(formError([rrow('A', [{ from: '2026-12-01', to: '2026-12-05' }, { from: '2026-12-13', to: '2026-12-14' }])], 1, cp), '구간 2에 근무일이 없습니다(제외 요일 확인)');
  // 구간 사이 빈 날은 근무일에서 빠진다: 12/1~5(5일) + 12/15~19(5일) = 10일(그 사이 2주차 5일은 안 셈)
  const r = rrow('A', [{ from: '2026-12-01', to: '2026-12-05' }, { from: '2026-12-15', to: '2026-12-19' }]);
  assert.equal(rowWorkdays(r.from, r.to, r.exclude, gapDays(r.ranges)), 10);
});

test('b48_build_preview_gap_week_excludes_person_there', () => {
  const dash = { boundaries: Array.from({ length: 12 }, (_, i) => ({ bid: `B${String(i).padStart(2, '0')}`, length_m: 1000, status: '진행예정', polygon: sq(i * 0.001) })) };
  // A: 1주차(12/1~5) + 3주차(12/15~19), 2주차는 빔. B: 3주 내내.
  const rows = [rrow('A', [{ from: '2026-12-01', to: '2026-12-05' }, { from: '2026-12-15', to: '2026-12-19' }]), rrow('B', [{ from: '2026-12-01', to: '2026-12-19' }])];
  const res = buildPreview(dash, rows);
  assert.deepEqual(res.weeks.map((w) => w.people.map((p) => `${p.name}${p.days}`).join(' ')), ['A5 B5', 'B5', 'A5 B5']);
  assert.equal(res.items.length, 12);
  assert.ok(!res.items.some((it) => it.name === 'A' && it.week === 2));
  // 사람마다 그 주 근무일·bids(sweep 순서)가 같이 나온다
  const w1a = res.weeks[0].people[0];
  assert.deepEqual(w1a.dates, ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']);
  assert.equal(w1a.bids.length, w1a.count);
  // params: 구간 둘이면 ranges, 하나면 예전 모양 그대로 + weeks(planOf)
  const params = assignParams(rows, null, planOf(res));
  assert.deepEqual(params.people[0], { name: 'A', from: '2026-12-01', to: '2026-12-19', exclude_weekdays: [], ranges: [{ from: '2026-12-01', to: '2026-12-05' }, { from: '2026-12-15', to: '2026-12-19' }] });
  assert.deepEqual(params.people[1], { name: 'B', from: '2026-12-01', to: '2026-12-19', exclude_weekdays: [] });
  assert.deepEqual(params.weeks.map((w) => [w.week, w.start, w.end, w.people.map((p) => p.name).join('')]),
    [[1, '2026-12-01', '2026-12-05', 'AB'], [2, '2026-12-08', '2026-12-12', 'B'], [3, '2026-12-15', '2026-12-19', 'AB']]);
  assert.deepEqual(params.weeks.flatMap((w) => w.people.flatMap((p) => p.bids)).sort(), res.items.map((it) => it.bid).sort());
});

test('b48_default_ranges_from_saved_params_old_and_new', () => {
  const saved = { people: [
    { name: 'A', from: '2026-12-01', to: '2026-12-19', exclude_weekdays: [0, 1], ranges: [{ from: '2026-12-01', to: '2026-12-05' }, { from: '2026-12-15', to: '2026-12-19' }] },
    { name: 'B', from: '2026-12-01', to: '2026-12-19', exclude_weekdays: [0, 1] },
  ] };
  const before = { today: '2026-11-20', kind: 'alley', last_assign: { alley: saved } };
  assert.deepEqual(defaultRanges(before, 'A'), saved.people[0].ranges);
  assert.deepEqual(defaultRanges(before, 'B'), [{ from: '2026-12-01', to: '2026-12-19' }]); // 옛 params = 구간 하나
  // 진행 중: 끝난 구간은 빼고, 오늘 걸친 구간은 오늘부터
  const during = { ...before, today: '2026-12-03' };
  assert.deepEqual(defaultRanges(during, 'A'), [{ from: '2026-12-03', to: '2026-12-05' }, { from: '2026-12-15', to: '2026-12-19' }]);
  assert.deepEqual(defaultRanges({ ...before, today: '2026-12-10' }, 'A'), [{ from: '2026-12-15', to: '2026-12-19' }]);
  const rows = defaultRows({ ...during, surveyors: ['A'], boundaries: [] });
  assert.deepEqual([rows[0].from, rows[0].to, rows[0].ranges.length], ['2026-12-03', '2026-12-19', 2]);
});

test('b48_main_days_skip_gap_of_main_only_run', () => {
  const dash = { kind: 'alley', last_assign: { main: { people: [{ name: 'A', from: '2026-12-01', to: '2026-12-12', exclude_weekdays: [0, 1],
    ranges: [{ from: '2026-12-01', to: '2026-12-02' }, { from: '2026-12-11', to: '2026-12-12' }] }] } } };
  assert.deepEqual(mainDays(dash, 'A'), ['2026-12-01', '2026-12-02', '2026-12-11', '2026-12-12']);
});

test('form_error_no_ranges_49', () => {
  const r = { name: 'A', include: true, from: '', to: '', ranges: [], exclude: new Set() };
  assert.equal(formError([r], 1), '달력에서 근무 구간을 고르세요');
  assert.equal(formError([{ ...r, include: false }, { ...r, name: 'B', include: true, ranges: undefined, from: '2026-11-10', to: '2026-11-14' }], 1), null);
});

// ---- 64차: 고정 배분(지도·목록에서 사람에게 고정 → 나머지 균등) ----
import { defaultPins, pinsInScope, pinSummary } from './assign.js';

const six = () => ({ boundaries: Array.from({ length: 6 }, (_, i) => ({ bid: `P${i}`, length_m: 1000, status: '진행예정', polygon: sq(i * 0.001) })) });

test('b64_build_preview_pins_count_toward_share', () => {
  const rows = [row('A', true, '2026-12-01', '2026-12-05'), row('B', true, '2026-12-01', '2026-12-05')];
  const res = buildPreview(six(), rows, new Map([['P5', 'A'], ['P4', 'A']])); // 동쪽 끝 둘을 A에 — 몫 3km → A 자동 1, B 자동 3
  const of = (n) => res.items.filter((it) => it.name === n).map((it) => it.bid).sort();
  assert.ok(of('A').includes('P4') && of('A').includes('P5'));
  assert.equal(of('A').length, 3);
  assert.equal(of('B').length, 3);
  const s = res.people.find((p) => p.name === 'A');
  assert.deepEqual([s.pin_count, s.pinned_m, s.auto_count, s.auto_m, s.total_m, s.days, s.over], [2, 2000, 1, 1000, 3000, 5, false]);
  assert.deepEqual(buildPreview(six(), rows, new Map([['P5', 'A'], ['P4', 'A']])).items, res.items); // 결정적
});

test('b64_build_preview_pins_over_share_warns', () => {
  const rows = [row('A', true, '2026-12-01', '2026-12-05'), row('B', true, '2026-12-01', '2026-12-05')];
  const res = buildPreview(six(), rows, new Map(['P0', 'P1', 'P2', 'P3'].map((b) => [b, 'A'])));
  assert.equal(res.items.filter((it) => it.name === 'A').length, 4); // 자동 0
  assert.deepEqual(res.over, ['A']);
  assert.equal(res.people.find((p) => p.name === 'A').over, true);
});

test('b64_build_preview_pins_outside_scope_rejected', () => {
  const dash = six();
  dash.boundaries[0].status = '완료';
  const rows = [row('A', true, '2026-12-01', '2026-12-05')];
  assert.deepEqual(buildPreview(dash, rows, new Map([['P0', 'A']])), { error: '고정한 바운더리 1개(P0)는 이번 배분 대상(진행예정)이 아닙니다 — 고정을 풀어 주세요' });
  // 다른 종류(이 dash에 없는 bid)는 이 종류 배분과 상관없다 — 무시
  assert.equal(buildPreview(dash, rows, new Map([['ZZ', 'A']])).items.length, 5);
});

test('b64_pin_person_not_included_or_without_days', () => {
  const rows = [row('A', true, '2026-12-01', '2026-12-05'), row('B', false, '2026-12-01', '2026-12-05')];
  const msg = 'B에게 고정한 바운더리가 있는데 배분할 사람에서 빠져 있습니다 — 포함하거나 고정을 풀어 주세요';
  assert.deepEqual(buildPreview(six(), rows, new Map([['P0', 'B']])), { error: msg });
  const full = { ...six(), today: '2026-11-20' };
  assert.equal(assignError(full, rows, 'alley', new Map([['P0', 'B']])), msg);
  assert.equal(assignError(full, rows, 'alley', new Map([['P0', 'A']])), null);
});

test('b64_assign_params_store_pins_and_old_params_still_load', () => {
  const rows = [row('A', true, '2026-12-01', '2026-12-05'), row('B', true, '2026-12-01', '2026-12-05')];
  const p = assignParams(rows, null, null, new Map([['P3', 'A'], ['P1', 'A']]));
  assert.deepEqual(p.people.map((x) => x.pins), [['P1', 'P3'], undefined]); // 고정이 없는 사람은 키도 없다
  assert.equal('pins' in assignParams(rows).people[0], false);
  // 기본값: 지난 run params의 pins — 지금도 그 사람 담당·진행예정인 것만(재분배로 넘어간 건 빼고)
  const dash = { ...six(), surveyors: ['A', 'B'], last_assign: { alley: { people: [{ name: 'A', pins: ['P1', 'P2', 'P9'] }, { name: 'B', pins: ['P3'] }] } } };
  dash.boundaries[1].assignee = 'A';
  dash.boundaries[2].assignee = 'B'; // A 고정이었는데 지금은 B 담당
  dash.boundaries[3].assignee = 'B';
  assert.deepEqual([...defaultPins(dash)], [['P1', 'A'], ['P3', 'B']]);
  assert.deepEqual([...defaultPins({ ...six(), surveyors: ['A'], last_assign: { alley: { people: [{ name: 'A', from: '2026-12-01', to: '2026-12-05' }] } } })], []);
  assert.deepEqual([...defaultPins({ ...six(), surveyors: ['A'] })], []);
});

test('b64_pins_in_scope_by_mode', () => {
  const full = { boundaries: [{ bid: 'M1', kind: 'main', status: '진행예정' }, { bid: 'A1', status: '진행예정' }, { bid: 'A2', status: '완료' }] };
  const pins = new Map([['M1', 'A'], ['A1', 'B'], ['A2', 'B']]);
  assert.deepEqual([...pinsInScope(full, pins, 'alley').use.keys()], ['A1', 'A2']);
  assert.equal(pinsInScope(full, pins, 'alley').otherKind, 1);
  assert.deepEqual([...pinsInScope(full, pins, 'both').use.keys()], ['M1', 'A1', 'A2']);
  assert.deepEqual(pinSummary(full, pins, 'B'), { count: 2, m: 0 });
});

test('b64_combined_preview_pins_per_kind', () => {
  const full = {
    today: '2026-11-20',
    boundaries: [
      { bid: 'M1', kind: 'main', length_m: 1000, status: '진행예정', polygon: sq(0) },
      { bid: 'M2', kind: 'main', length_m: 1000, status: '진행예정', polygon: sq(0.001) },
      { bid: 'A1', length_m: 1000, status: '진행예정', polygon: sq(0.01) },
      { bid: 'A2', length_m: 1000, status: '진행예정', polygon: sq(0.011) },
    ],
  };
  const rows = [row('A', true, '2026-12-01', '2026-12-05'), row('B', true, '2026-12-01', '2026-12-05')];
  rows[0].mainDays = new Set(['2026-12-01']);
  rows[1].mainDays = new Set(['2026-12-02']);
  const res = buildCombinedPreview(full, rows, new Map([['M2', 'A'], ['A1', 'B']]));
  assert.equal(res.main.items.find((it) => it.bid === 'M2').name, 'A');
  assert.equal(res.alley.items.find((it) => it.bid === 'A1').name, 'B');
  const bad = buildCombinedPreview(full, [rows[0], { ...rows[1], mainDays: new Set() }], new Map([['M1', 'B']]));
  assert.deepEqual(bad, { error: '메인도로: B에게 고정한 바운더리가 있는데 근무일이 없습니다 — 기간·메인도로 날을 확인하세요' });
});

// ---- 76차: 투입 계획표 기준 ----
// A = 메인도로 12/6(일 — 12-18부터 휴무 요일이라 빠짐)·12/8 · 골목길 12/1~12/3, B = 골목길만 12/9~12/12, C = 계획표에 없음. 11/30(조사기간 밖)은 버린다.
const SCHED = new Map([
  ['A', { main: ['2026-12-06', '2026-12-08'], alley: ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'] }],
  ['B', { main: [], alley: ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12'] }],
]);
const SCHED_DASH = { ...COMBO, surveyors: ['A', 'B', 'C'] };

test('b76 scheduleDaysFor·schedDays: 오늘 이후 · 조사기간 안만', () => {
  assert.deepEqual(scheduleDaysFor(SCHED_DASH, ['2026-11-30', '2026-12-01', '2026-12-20']), ['2026-12-01']);
  assert.deepEqual(scheduleDaysFor({ ...SCHED_DASH, today: '2026-12-02' }, ['2026-12-01', '2026-12-02']), ['2026-12-02']);
  assert.deepEqual(schedDays(SCHED_DASH, SCHED, 'C'), { main: [], alley: [] });
});

test('b76 schedInclude: 그 대상 날이 있는 사람만 포함 · 끄면 손으로 고른 포함으로', () => {
  const rows = defaultRows(dashOfKind(SCHED_DASH, 'alley'));
  rows[2].include = false; // C를 손으로 뺐다
  schedInclude(SCHED_DASH, rows, 'main', SCHED);
  assert.deepEqual(rows.map((r) => r.include), [true, false, false]);
  schedInclude(SCHED_DASH, rows, 'both', SCHED);
  assert.deepEqual(rows.map((r) => r.include), [true, true, false]);
  schedInclude(SCHED_DASH, rows, 'both', null);
  assert.deepEqual(rows.map((r) => r.include), [true, true, false]);
  assert.equal(rows[0].manualInclude, undefined);
});

test('b76 schedFormError·assignError: 포함했는데 그 종류 날이 없으면 막는다', () => {
  const rows = defaultRows(dashOfKind(SCHED_DASH, 'alley')).map((r) => ({ ...r, include: r.name !== 'C' }));
  assert.equal(schedFormError(SCHED_DASH, rows, 'alley', SCHED), null);
  assert.match(schedFormError(SCHED_DASH, rows, 'main', SCHED), /^B: 계획표에 메인도로 근무일이 없습니다/);
  assert.equal(assignError(SCHED_DASH, rows, 'both', new Map(), SCHED), null);
  // 손으로 정한 기간이 틀려도(시작일 비움) 계획표 기준이면 막지 않는다
  assert.equal(assignError(SCHED_DASH, rows.map((r) => ({ ...r, from: '' })), 'alley', new Map(), SCHED), null);
});

test('b76 buildPreview(골목길) + schedRows: 근무일 = 계획표 골목길 날 그대로, 몫은 근무일 비례', () => {
  const dash = dashOfKind(SCHED_DASH, 'alley');
  // 대화상자는 먼저 schedInclude로 계획표에 없는 C를 빼 둔다(109차: C 줄은 손으로 정한 그대로 지나감)
  const base = defaultRows(dash);
  schedInclude(dash, base, 'alley', SCHED);
  const rows = schedRows(dash, base, SCHED, 'alley');
  assert.deepEqual(rows.slice(0, 2).map((r) => [r.include, r.from, r.to]), [[true, '2026-12-01', '2026-12-08'], [true, '2026-12-09', '2026-12-12']]);
  assert.equal(rows[2].include, false);
  assert.equal(rows[2].from, base[2].from); // 계획표 날로 바꾸지 않음
  const res = buildPreview(dash, rows);
  const dates = (n) => res.weeks.flatMap((w) => w.people.filter((p) => p.name === n).flatMap((p) => p.dates));
  assert.deepEqual(dates('A'), ['2026-12-01', '2026-12-02', '2026-12-03']);
  assert.deepEqual(dates('B'), ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12']); // 12/12 토 — 휴무 요일 아님, 계획표 그대로
  const share = Object.fromEntries(res.people.map((p) => [p.name, p.total_m]));
  assert.equal(share.A + share.B, 12000);
  const sm = Object.fromEntries(res.people.map((p) => [p.name, p.share_m]));
  assert.ok(Math.abs(sm.A - (12000 * 3) / 7) < 1e-6 && Math.abs(sm.B - (12000 * 4) / 7) < 1e-6);
  assert.equal(res.people.find((p) => p.name === 'A').days, 3);
});

test('b76 buildCombinedPreview + 계획표: 메인도로 = 계획표 메인도로 날(휴무 요일 일요일은 빠짐), 골목길 = 골목길 날, 겹치지 않음', () => {
  const rows = defaultRows(dashOfKind(SCHED_DASH, 'alley')).map((r) => ({ ...r, include: r.name !== 'C' }));
  const res = buildCombinedPreview(SCHED_DASH, rows, new Map(), SCHED);
  assert.ok(!res.error, res.error);
  assert.deepEqual(res.mainDays.get('A'), ['2026-12-08']); // 12-18: 12/6(일)은 도시 휴무 요일
  assert.equal(res.mainDays.has('B'), false);
  assert.equal(res.main.items.length, 2);
  assert.ok(res.main.items.every((it) => it.name === 'A'));
  assert.equal(res.alley.items.length, 6);
  noOverlap(res);
  // params: A의 main_days가 A의 from~to 안(서버 검사)
  const mp = mainParams(rows, res.mainDays, planOf(res.main));
  assert.deepEqual(mp.people.map((p) => [p.name, p.from, p.to]), [['A', '2026-12-08', '2026-12-08']]);
  const ap = assignParams(res.alleyRows, res.mainDays, planOf(res.alley));
  const a = ap.people.find((p) => p.name === 'A');
  assert.ok(a.main_days.every((d) => d >= a.from && d <= a.to));
  assert.deepEqual(ap.people.map((p) => p.name), ['A', 'B']);
});

test('undo_gone_text_74', async () => {
  const { undoGoneText } = await import('./errors.js');
  assert.equal(undoGoneText(0), '');
  assert.equal(undoGoneText(2), ' · 삭제된 조사자 2개는 미배정으로 되돌렸습니다');
});


// ---- 109차: 투입 계획표에 없는 사람 — 체크하면 예전 달력(손으로 정한 기간·제외 요일·메인도로 날)으로 ----
test('b109 unsched: 계획표에 이름이 없을 때만(계획표 날이 0일인 사람은 아님)', () => {
  assert.equal(unsched(SCHED, 'C'), true);
  assert.equal(unsched(SCHED, 'B'), false); // B는 메인도로 날 0이지만 계획표에 있음
  assert.equal(unsched(null, 'C'), false); // 계획표 기준이 아니면 해당 없음
});

test('b109 schedInclude: 계획표에 없는 사람은 처음 켤 때만 빼고, 그 뒤엔 체크한 대로(대상을 바꿔도 유지)', () => {
  const rows = defaultRows(dashOfKind(SCHED_DASH, 'alley'));
  schedInclude(SCHED_DASH, rows, 'alley', SCHED);
  assert.equal(rows.find((r) => r.name === 'C').include, false);
  rows.find((r) => r.name === 'C').include = true; // 관리자가 체크
  schedInclude(SCHED_DASH, rows, 'main', SCHED); // 대상 바꿈
  assert.equal(rows.find((r) => r.name === 'C').include, true);
});

test('b109 schedFormError·assignError: 계획표에 없는 사람을 체크하면 예전처럼 기간 검사', () => {
  const rows = defaultRows(dashOfKind(SCHED_DASH, 'alley')).map((r) => ({ ...r, include: true }));
  const c = rows.find((r) => r.name === 'C');
  assert.equal(schedFormError(SCHED_DASH, rows, 'alley', SCHED), null); // 기본 기간이 맞으면 통과
  c.from = '';
  assert.match(schedFormError(SCHED_DASH, rows, 'alley', SCHED), /^C\(계획표에 없음\): /);
  assert.match(assignError(SCHED_DASH, rows, 'alley', new Map(), SCHED), /^C\(계획표에 없음\): /);
});

test('b109 buildPreview + schedRows: 계획표에 없는 C는 손으로 정한 기간에 배분, A·B는 계획표 날', () => {
  const dash = dashOfKind(SCHED_DASH, 'alley');
  const base = defaultRows(dash).map((r) => (r.name === 'C' ? { ...r, include: true, from: '2026-12-01', to: '2026-12-05', ranges: [{ from: '2026-12-01', to: '2026-12-05' }] } : r));
  const rows = schedRows(dash, base, SCHED, 'alley');
  const res = buildPreview(dash, rows);
  assert.ok(!res.error, res.error);
  const dates = (n) => res.weeks.flatMap((w) => w.people.filter((p) => p.name === n).flatMap((p) => p.dates));
  assert.ok(dates('C').length > 0 && dates('C').every((d) => d >= '2026-12-01' && d <= '2026-12-05'), JSON.stringify(dates('C')));
  assert.deepEqual(dates('A'), ['2026-12-01', '2026-12-02', '2026-12-03']); // 계획표 그대로
  assert.ok(res.people.some((p) => p.name === 'C' && p.total_m > 0));
});

test('b109 buildCombinedPreview: 계획표에 없는 C의 메인도로 = 손으로 고른 날, 골목길은 그 날을 뺀 근무일', () => {
  const base = defaultRows(dashOfKind(SCHED_DASH, 'alley')).map((r) => (r.name === 'C'
    ? { ...r, include: true, from: '2026-12-01', to: '2026-12-12', ranges: [{ from: '2026-12-01', to: '2026-12-12' }], mainDays: new Set(['2026-12-04']) } : r));
  const res = buildCombinedPreview(SCHED_DASH, base, new Map(), SCHED);
  assert.ok(!res.error, res.error);
  assert.deepEqual(res.mainDays.get('C'), ['2026-12-04']);
  assert.deepEqual(res.mainDays.get('A'), ['2026-12-08']); // 12-18: 12/6(일)은 도시 휴무 요일 // 계획표 그대로
  noOverlap(res);
  assert.ok(!(res.alleyDays.get('C') ?? []).includes('2026-12-04'));
});

// 12-18 배분 지시(Claude가 읽은 조건)를 줄·계획표에 입히기
import { subtractRanges, applyInstr, applyInstrSched, preferOf, weekList, instrLines } from './assign.js';

test('b1218_instr_exclusion_cuts_ranges_and_main_days', () => {
  assert.deepEqual(subtractRanges([{ from: '2026-12-20', to: '2027-01-16' }], [{ from: '2026-12-22', to: '2026-12-26' }]),
    [{ from: '2026-12-20', to: '2026-12-21' }, { from: '2026-12-27', to: '2027-01-16' }]);
  assert.deepEqual(subtractRanges([{ from: '2026-12-22', to: '2026-12-26' }], [{ from: '2026-12-20', to: '2026-12-31' }]), []);
  const rows = [
    { name: 'A', include: true, from: '2026-12-20', to: '2027-01-16', ranges: [{ from: '2026-12-20', to: '2027-01-16' }], exclude: new Set([0, 1]), mainDays: new Set(['2026-12-23', '2026-12-30']) },
    { name: 'B', include: true, from: '2026-12-22', to: '2026-12-26', ranges: [{ from: '2026-12-22', to: '2026-12-26' }], exclude: new Set([0, 1]), mainDays: new Set() },
  ];
  const instr = { people: [{ name: 'A', exclude: [{ from: '2026-12-22', to: '2026-12-26' }], prefer: 'N' }, { name: 'B', exclude: [{ from: '2026-12-20', to: '2026-12-31' }], prefer: '' }], unknown: [] };
  const [a, b] = applyInstr(rows, instr);
  assert.deepEqual(a.ranges, [{ from: '2026-12-20', to: '2026-12-21' }, { from: '2026-12-27', to: '2027-01-16' }]);
  assert.deepEqual([...a.mainDays], ['2026-12-30']);
  assert.equal(b.include, false);
  assert.equal(rows[0].ranges.length, 1, '원래 줄은 그대로');
  assert.equal(applyInstr(rows, null), rows);
  assert.deepEqual([...preferOf(instr)], [['A', 'N']]);
  const sched = new Map([['A', { main: ['2026-12-23'], alley: ['2026-12-24', '2026-12-30'] }]]);
  assert.deepEqual(applyInstrSched(sched, instr).get('A'), { main: [], alley: ['2026-12-30'] });
  assert.deepEqual(instrLines(instr), ['A: 12/22~12/26 빼기', 'A: 북쪽 위주', 'B: 12/20~12/31 빼기']);
  assert.deepEqual(weekList('2026-12-20', '2027-01-02').map((w) => [w.week, w.start, w.end]),
    [[1, '2026-12-22', '2026-12-26'], [2, '2026-12-29', '2027-01-02']]);
});
// 12-18(사용자 「조사자 스케줄 넣을 때는 휴무 적용이 안돼」): 계획표 기준이어도 도시 휴무(요일·지정 휴무일)는 쉰다
test('b1218 계획표 기준 + 도시 휴무: 지정 휴무일·휴무 요일은 계획표 날에서 빠지고 미리보기 근무일에도 없다', () => {
  const dash = { ...dashOfKind(SCHED_DASH, 'alley'), holidays: { weekly: [0, 1], dates: [{ day: '2026-12-02', note: '국경일' }, { day: '2026-12-10', note: '' }] } };
  assert.deepEqual(scheduleDaysFor(dash, ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-06']), ['2026-12-01', '2026-12-03']);
  const base = defaultRows(dash);
  schedInclude(dash, base, 'alley', SCHED);
  const rows = schedRows(dash, base, SCHED, 'alley');
  const res = buildPreview(dash, rows);
  assert.ok(!res.error, res.error);
  const dates = (n) => res.weeks.flatMap((w) => w.people.filter((p) => p.name === n).flatMap((p) => p.dates));
  assert.deepEqual(dates('A'), ['2026-12-01', '2026-12-03']);
  assert.deepEqual(dates('B'), ['2026-12-09', '2026-12-11', '2026-12-12']);
});
test('b1218 schedOffDropped: 휴무일이라 뺀 계획표 날을 사람마다 센다(오늘 이후·조사기간 안만)', async () => {
  const { schedOffDropped } = await import('./assign.js');
  const dash = { ...SCHED_DASH, holidays: { weekly: [0, 1], dates: [{ day: '2026-12-02', note: '' }] } };
  assert.deepEqual(schedOffDropped(dash, SCHED), [{ name: 'A', n: 2 }]); // 12/2 지정 휴무 · 12/6(일) — 11/30(월)은 조사기간 밖
  assert.deepEqual(schedOffDropped({ ...dash, holidays: { weekly: [], dates: [] } }, SCHED), []);
  assert.deepEqual(schedOffDropped(dash, null), []);
});
// 12-18(사용자 「달력에서 일정 넣을 때 기본 휴무도 같이 체크돼 — 도시별로 설정된 것만」)
test('b1218 ownExclude: 지난 배분에 딸려 온 기본 휴무(일·월 통째)와 도시 휴무 요일은 빼고, 개인 제외 요일만 남긴다', async () => {
  const { ownExclude } = await import('./assign.js');
  const dash = { holidays_default: { weekly: [0, 1], dates: [] } };
  assert.deepEqual([...ownExclude(dash, [0, 1])], []); // 예전 기본 휴무가 딸려 옴
  assert.deepEqual([...ownExclude(dash, [0, 1, 3])], [3]); // 수요일은 그 사람 제외
  assert.deepEqual([...ownExclude(dash, [0])], []); // 이 시험의 도시 휴무(OFF 기본 일·월)라 잠긴 체크로 따로 보임 — exclude엔 안 담음
  assert.deepEqual([...ownExclude(dash, [0, 5])], [5]); // 일·월을 통째로 담지 않았으면 기본이 딸려 온 게 아님 — 금요일은 그 사람 것
  assert.deepEqual([...ownExclude({}, [0, 1, 4])], [4]); // holidays_default 없으면 일·월
  assert.deepEqual([...ownExclude(dash, [])], []);
});