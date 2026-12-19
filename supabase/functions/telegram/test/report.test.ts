// 12-17 report: 위클리 계산법(웹 mapreport.js·format.js)과 같은 숫자 · 그날 실적 규칙 · 문서 묶음이 docs/domain과 같은지
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { cityReport, km2, type Bnd } from '../report.ts';
import { DOCS } from '../docs.gen.ts';
// @ts-ignore 웹 JS(타입 없음)
import { mainDoneKm, alleyDoneKm } from '../../../../web/js/lib/mapreport.js';
// @ts-ignore
import { combinedKpi, pct } from '../../../../web/js/lib/format.js';
// @ts-ignore
import { botDocs } from '../../../../scripts/gen_bot_docs.mjs';

const B: Bnd[] = [
  { bid: 'M-1', kind: 'main', status: '진행중', length_m: 5000, done_m: 1234.5, assignee: '갑' },
  { bid: 'M-2', kind: 'main', status: '완료', length_m: 3000, done_m: 10, end_date: '2026-12-17', assignee: '을' },
  { bid: 'ZD_1', kind: 'alley', status: '완료', length_m: 10000, done_m: 2000, rk4_length_m: 1500, end_date: '2026-12-17', assignee: '갑' },
  { bid: 'ZD_2', kind: 'alley', status: '완료', length_m: 8000, rk4_total_m: 900, end_date: '2026-12-10', assignee: '을' },
  { bid: 'ZD_3', kind: 'alley', status: '완료', length_m: 4000, length_src: 'attr', alley_length_m: 3700, end_date: '2026-12-17', assignee: '을' },
  { bid: 'ZD_4', kind: 'alley', status: '진행중', length_m: 6000, done_m: 3000, done_rk4_m: 200, assignee: '갑' },
];

test('12-17 report 누적 = 위클리(메인+골목) = 대시보드 완료 연장, 진행률·총 연장도 대시보드와 같다', () => {
  for (const [total_m, total_src] of [[null, null], [40000, '시트'], [30000, '메시']] as const) {
    const r = cityReport({ city_id: 1, boundaries: B, total_m, total_src }, '2026-12-17', '2026-12-17', [], true);
    assert.equal(r.누적.메인도로_km, km2(mainDoneKm(B, '2026-12-17', '2026-12-17') * 1000));
    assert.equal(r.누적.골목길_km, km2(alleyDoneKm(B, '2026-12-17', '2026-12-17') * 1000));
    const k = combinedKpi(B.filter((b) => b.kind !== 'main'), B.filter((b) => b.kind === 'main'), total_m, total_src);
    assert.equal(r.누적.완료_km, km2(k.done_m));
    assert.equal(r.누적.총연장_km, km2(k.total_m));
    assert.equal(r.누적.진행률, pct(k.done_m, k.total_m));
  }
});

test('12-17 report 그날: 골목 = 그날 완료 골목(RK4는 메인으로), 메인 = daily_done.main_m, 조사자별, 계산 전 표시', () => {
  const r = cityReport({ city_id: 1, boundaries: B, cities: [{ id: 1, name: '제다' }] }, '2026-12-17', '2026-12-17',
    [{ name: '갑', main_m: 500 }, { name: '병', main_m: 250 }], false);
  assert.equal(r.city, '제다');
  assert.equal(r.computed, false);
  // 골목: ZD_1 10000−1500 = 8500, ZD_3(속성) 4000−300 = 3700 · 메인: RK4 1500 + 300 + daily_done 750 (M-2 완료는 그날 메인 링크로만)
  assert.deepEqual(r.그날, {
    메인도로_km: '2.55', 골목길_km: '12.20', 합계_km: '14.75',
    조사자: [
      { 이름: '갑', 메인도로_km: '2.00', 골목길_km: '8.50', 합계_km: '10.50' },
      { 이름: '병', 메인도로_km: '0.25', 골목길_km: '0.00', 합계_km: '0.25' },
      { 이름: '을', 메인도로_km: '0.30', 골목길_km: '3.70', 합계_km: '4.00' },
    ],
    완료_구역: ['ZD_1', 'ZD_3'],
  });
});

// 12-19 최종 리뷰 C1: docs/는 공개 저장소에 안 올린다(gitignore) — GitHub 러너(ai-fix 시험)에선 건너뛰고 이 PC에선 그대로 돈다.
// docs 도구가 docs.gen.ts를 읽는 것은 tools.test.ts가 늘 본다.
const DOMAIN = new URL('../../../../docs/domain', import.meta.url);
test('12-17 docs.gen.ts = docs/domain/*.md (고치면 node scripts/gen_bot_docs.mjs)', { skip: !existsSync(DOMAIN) && 'docs/domain 없음(공개 저장소)' }, () => {
  assert.equal(readFileSync(new URL('../docs.gen.ts', import.meta.url), 'utf8'), botDocs());
  assert.ok(DOCS['연장'].includes('위클리'));
});
