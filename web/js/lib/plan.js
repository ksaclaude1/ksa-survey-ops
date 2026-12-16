// 48차 주차별 계획 · 일일 계획 — 확정한 자동 배분 run의 params.weeks(ui/assign.js planOf)에서 뽑는다. 순수 함수.
// run = { kind: 'alley'|'main', weeks: [{week, start, end, people: [{name, carry_m, dates, bids}]}] }
//   (assign_plan 응답 — 그 종류 마지막 미취소 run의 params.weeks. 대시보드에는 has_plan만, 리뷰 M1). weeks가 없으면(48차 전 run) 계획을 못 뽑는다.
// km = 지금 dash.boundaries의 length_m(바운더리를 지웠으면 그 bid는 건너뛴다).
//
// 일일 나누기 규칙: 사람의 한 주 = 그 주 근무일(dates) n일, 짐 = 이월(carry_m) + 배분 연장 합, 하루 목표 = 짐 / n.
// 이월을 먼저 앞에 깔고(위치 0~carry) clusterSweep 순서대로 바운더리를 이어 놓는다 — 바운더리는 나누지 않고 시작 위치가 든 날
// (⌊시작 위치 / 하루 목표⌋, 마지막 날을 넘지 않게)에 간다. 그래서 하루 목표보다 큰 바운더리는 그날 하나만 받고, 그 길이가 덮는
// 다음 날(들)은 그 바운더리 이름 + "이어서"(93차, 개수·km 0), 이월이 덮는 앞날은 "이월 이어서". 휴무일·구간 사이 빈 날·제외 요일은 dates에
// 없으니 행도 없다(근무일만 행).
import { km, kmPlain } from './format.js';

const KIND_LABEL = { main: '메인도로', alley: '골목길' };
const KIND_ORDER = { main: 0, alley: 1 };
const EPS = 1e-9;

const lengthsOf = (dash) => new Map((dash.boundaries ?? []).map((b) => [b.bid, b.length_m ?? 0]));

/** 그 run의 주차별 계획: {kind, weeks: [{week, start, end, rows: [{name, days, bids, count, m}], total: {days, count, m}}]} | null(weeks 없음). */
export function weeklyPlan(run, dash) {
  if (!Array.isArray(run?.weeks)) return null;
  const len = lengthsOf(dash);
  return {
    kind: run.kind,
    weeks: run.weeks.map((w) => {
      const rows = w.people.map((p) => {
        const bids = p.bids.filter((b) => len.has(b));
        return { name: p.name, days: p.dates.length, bids, count: bids.length, m: bids.reduce((s, b) => s + len.get(b), 0) };
      });
      const total = rows.reduce((t, r) => ({ days: t.days + r.days, count: t.count + r.count, m: t.m + r.m }), { days: 0, count: 0, m: 0 });
      return { week: w.week, start: w.start, end: w.end, rows, total };
    }),
  };
}

/** 그 run의 일일 계획: {kind, rows: [{day, week, name, bids, count, m, note}]} (날짜순, 같은 날은 run의 사람 순서) | null. */
export function dailyPlan(run, dash) {
  if (!Array.isArray(run?.weeks)) return null;
  const len = lengthsOf(dash);
  const rows = [];
  for (const w of run.weeks) {
    for (const p of w.people) {
      const n = p.dates.length;
      if (!n) continue;
      const bids = p.bids.filter((b) => len.has(b));
      const carry = p.carry_m ?? 0;
      const per = (carry + bids.reduce((s, b) => s + len.get(b), 0)) / n;
      const day = p.dates.map((d) => ({ day: d, week: w.week, name: p.name, bids: [], count: 0, m: 0, note: '' }));
      let pos = carry;
      for (const b of bids) {
        const i = per > 0 ? Math.min(n - 1, Math.floor(pos / per + EPS)) : 0;
        day[i].bids.push(b);
        day[i].count += 1;
        day[i].m += len.get(b);
        pos += len.get(b);
      }
      // 93차(사용자 "앞 구역 이어서 말고, 앞 구역 바운더리명을 넣고 이어서라고 넣자"): 이어 가는 날은 바운더리 칸에 그 앞 구역(앞날 마지막
      // 바운더리) 이름 + 비고 '이어서' — 개수·km는 0 그대로(앞날에 이미 셌다). 이월이 덮는 날은 그대로 '이월 이어서'.
      let prev = null;
      day.forEach((r, i) => {
        if (r.count) {
          prev = r.bids[r.bids.length - 1];
          return;
        }
        if (!(per > 0)) return;
        if (i * per < carry - EPS) r.note = '이월 이어서';
        else if (prev) Object.assign(r, { bids: [prev], note: '이어서' });
        else r.note = '앞 구역 이어서';
      });
      rows.push(...day);
    }
  }
  const order = new Map();
  for (const w of run.weeks) for (const p of w.people) if (!order.has(p.name)) order.set(p.name, order.size);
  rows.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : order.get(a.name) - order.get(b.name)));
  return { kind: run.kind, rows };
}

const period = (w) => `${w.start}~${w.end}`;

export const WEEKLY_HEAD = ['종류', '주차', '기간', '조사자', '근무일', '바운더리', '개수', 'km'];
export const DAILY_HEAD = ['종류', '날짜', '주차', '조사자', '바운더리', '개수', 'km', '비고'];

// km 글자: 화면 표는 공유 km()(소수 2자리 + 천 단위 쉼표, 45차), CSV는 kmPlain(같은 반올림, 쉼표 없음) — fmt로 고른다.
/** 주차별 계획 표 행(글자 배열) — 종류(메인도로 먼저) → 주차 → 사람, 주마다 끝에 '합계' 행. */
export function weeklyRows(plans, fmt = kmPlain) {
  const out = [];
  for (const p of [...plans].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])) {
    for (const w of p.weeks) {
      for (const r of w.rows) out.push([KIND_LABEL[p.kind], `${w.week}주차`, period(w), r.name, `${r.days}일`, r.bids.join(' '), String(r.count), fmt(r.m)]);
      out.push([KIND_LABEL[p.kind], `${w.week}주차`, period(w), '합계', `${w.total.days}일`, '', String(w.total.count), fmt(w.total.m)]);
    }
  }
  return out;
}

/** 일일 계획 표 행 — 날짜순(같은 날은 메인도로 먼저, 그다음 사람 순서). */
export function dailyRows(plans, fmt = kmPlain) {
  const all = plans.flatMap((p) => p.rows.map((r, i) => ({ ...r, kind: p.kind, i })));
  all.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.i - b.i));
  return all.map((r) => [KIND_LABEL[r.kind], r.day, `${r.week}주차`, r.name, r.bids.join(' '), String(r.count), fmt(r.m), r.note]);
}

/** CSV 글자 — 맨 앞 BOM(엑셀이 한글을 UTF-8로 읽게), 줄바꿈 CRLF, 쉼표·따옴표·줄바꿈이 든 칸은 따옴표로(안의 "는 ""). */
export function toCsv(rows) {
  const cell = (v) => (/[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
  return `﻿${rows.map((r) => r.map((v) => cell(String(v))).join(',')).join('\r\n')}\r\n`;
}

/** 파일 이름 — {도시}_주차별계획_{YYYYMMDD}.csv / {도시}_일일계획_{YYYYMMDD}.csv(파일 이름에 못 쓰는 글자는 _). */
export function planFileName(city, which, today) {
  const safe = String(city || '도시').replace(/[\\/:*?"<>|]/g, '_');
  return `${safe}_${which === 'daily' ? '일일계획' : '주차별계획'}_${today.replaceAll('-', '')}.csv`;
}

/** 61차: {도시}_{what}_{YYYYMMDD}.csv(파일 이름에 못 쓰는 글자는 _) — 일일 조사거리 CSV. */
export const csvFileName = (city, what, today) => `${String(city || '도시').replace(/[\\/:*?"<>|]/g, '_')}_${what}_${today.replaceAll('-', '')}.csv`;
