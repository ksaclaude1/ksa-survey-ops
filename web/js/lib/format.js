import { attrOff } from './attrlen.js';

// 숫자·날짜 표시 형식 — 순수 함수, DOM 없음. 45차(사용자 "연장을 소수점 둘째 자리까지 나오게 해줘. 모든 연장 다"): km 소수 2자리 + 천 단위 쉼표.

/** n을 decimals자리로 반올림(0.5는 항상 멀어지는 쪽, 부동소수점 잡음은 toPrecision으로 제거). */
function roundHalfAwayFromZero(n, decimals) {
  const factor = 10 ** decimals;
  const sign = n < 0 ? -1 : 1;
  const clean = Number(Math.abs(n).toPrecision(12));
  return (sign * Math.round(clean * factor)) / factor;
}

// 15차(속도): toLocaleString(옵션)은 부를 때마다 포맷터를 새로 만든다 — 1,200행 표·지도 툴팁에서 수백 ms. 하나를 같이 쓴다.
const KM_FMT = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** m(미터) → km 문자열, 소수 2자리 + ',' 천 단위(화면의 모든 연장이 이것 하나로). null은 '–'. */
export function km(m) {
  if (m == null) return '–';
  return KM_FMT.format(roundHalfAwayFromZero(m / 1000, 2));
}

/** 48차 CSV용 — km()와 같은 반올림·소수 2자리, 천 단위 쉼표 없이(엑셀이 숫자로 읽게). null은 ''. */
export function kmPlain(m) {
  if (m == null) return '';
  return roundHalfAwayFromZero(m / 1000, 2).toFixed(2);
}

/** done/total 백분율 문자열, 소수 1자리 + '%', 100.0% 상한. total <= 0이면 '0.0%'. */
export function pct(done, total) {
  if (!(total > 0)) return '0.0%';
  const value = Math.min(100, (done / total) * 100);
  return `${roundHalfAwayFromZero(value, 1).toFixed(1)}%`;
}

/** m(미터) → 'N.NN km'. null은 '–'. 45차: 1 km 미만도 m 대신 km 소수 2자리(31 m → 0.03 km). */
export function distLabel(m) {
  if (m == null) return '–';
  return `${km(m)} km`;
}

/** 'YYYY-MM-DD' → 'MM/DD'. */
export function mmdd(dateStr) {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) throw new Error('bad_date');
  return `${m[1]}/${m[2]}`;
}

/** 102차(「현장 완료는 도시 진행률은 올라가면 안되고, 조사자별 진행률만」): 도시 진행률에 세는 완료 연장 — 완료면 연장 전부,
 * 현장 조사자 바운더리(완료 전)는 RK4 몫만, 그 밖은 min(done_m, 연장).
 * 119차(「시트는 단순 완료처리된 연장을 계산하거든 … 골목길은 그러기로 한 거 아니야??」): 골목길(kind ≠ 'main')은 완료일 때만 연장 전부,
 * 아니면 0 — 진행중·진행예정의 부분 완료(done_m·RK4)는 안 센다. 메인도로는 위 규칙 그대로. 조사자별은 reassign.js doneOf. */
export function cityDoneOf(b) {
  const len = b.length_m ?? 0;
  if (b.status === '완료') return len;
  if (b.kind !== 'main') return 0;
  const d = Math.min(b.done_m ?? 0, len);
  return b.assignee_field ? Math.min(b.done_rk4_m ?? 0, d) : d;
}

/**
 * 도시 KPI(바운더리마다 cityDoneOf): 완료 행은 length_m 전체, 골목길 미완료는 0(119차), 메인도로 진행중·진행예정은 min(done_m, length_m). done_m은 서버의 보이는 완료 연장
 * (T2b: 사람이 진행중·진행예정으로 내린 바운더리는 RK4 센 연장만 — 진행예정이어도 그 RK4는 센다).
 * total_m = cityTotalM(있으면) 또는 바운더리 length_m 합. pct는 0..100 사이 반올림 안 한 수.
 */
export function kpi(boundaries, cityTotalM) {
  let boundaryTotal = 0;
  let done_m = 0;
  for (const b of boundaries) {
    boundaryTotal += b.length_m;
    done_m += cityDoneOf(b);
  }
  const total_m = cityTotalM != null ? cityTotalM : boundaryTotal;
  const pctValue = total_m > 0 ? Math.min(100, (done_m / total_m) * 100) : 0;
  return { total_m, done_m, pct: pctValue };
}

/**
 * 메인도로·골목길을 합친 도시 KPI(R27 §5). total_src가 '시트'면 total_m은 alley 쪽(= cityTotalM, 시트가
 * 전체 지역 수치라 메인 칸을 더하면 중복) 그대로 쓰고, '메시'·null이면 alley + main(메시 total_m은 골목
 * 등급 기준이라 메인 칸이 안 들어 있어 더해야 한다).
 */
export function combinedKpi(alleyBoundaries, mainBoundaries, cityTotalM, totalSrc) {
  const alley = kpi(alleyBoundaries, cityTotalM);
  const main = kpi(mainBoundaries, null);
  const done_m = alley.done_m + main.done_m;
  const total_m = totalSrc === '시트' ? alley.total_m : alley.total_m + main.total_m;
  const pctValue = total_m > 0 ? Math.min(100, (done_m / total_m) * 100) : 0;
  return { alley, main, done_m, total_m, pct: pctValue };
}

/**
 * 11차 [전체] 탭: 도시별 줄(app_overview rows — 서버가 combinedKpi와 같은 규칙으로 센 total_m·done_m·counts)을 합친다.
 * pct = 합친 done/total(0..100, 반올림 안 함). 도시마다 pct는 그 도시 줄에서 같은 식으로.
 */
export function overviewTotals(rows) {
  const counts = { 진행예정: 0, 진행중: 0, 완료: 0 };
  let total_m = 0;
  let done_m = 0;
  for (const r of rows) {
    total_m += r.total_m ?? 0;
    done_m += r.done_m ?? 0;
    for (const k of Object.keys(counts)) counts[k] += r.counts?.[k] ?? 0;
  }
  const pctValue = total_m > 0 ? Math.min(100, (done_m / total_m) * 100) : 0;
  return { total_m, done_m, pct: pctValue, counts };
}

/**
 * 49차 D(리뷰 I1·I2): 총 연장·조사 완료를 메인도로 / RK4 / 골목길로 — 큰 숫자(kpi·combinedKpi·app_overview)와 **같은 바운더리 규칙**이라
 * 세 부분 합 = 큰 숫자. 바운더리마다:
 *   총: 메인 = length_m. 골목 = RK4 rk4Of(51차: rk4_length_m — 연장과 같은 출처 — ?? 엔진 rk4_total_m, 연장까지) + 나머지.
 *   완료: 완료 행 = length_m 전부(골목은 RK4 = 같은 rk4Of — 총 연장 RK4와 같은 숫자, 51차 보정 1; 없으면 센 done_rk4_m),
 *         그 밖 = min(done_m, length_m) 중 RK4 = min(done_rk4_m, 그 값)(엔진이 센 값 그대로).
 * dash = {boundaries, total_m, total_src, rk4_ready, has_city_total?([전체] 줄)}.
 * cityTotal = 큰 숫자가 도시 총 연장(시트, 또는 메시 + cities.total_m) — 부분은 그래도 바운더리로 나누되 화면이 '바운더리 합 기준'으로
 *   적는다(합이 큰 숫자와 다를 수 있음, 조정자 재판정). 바운더리가 하나도 없으면 mode 'empty'(구분 없음). mode:
 *   'none' — RK4를 만들 수 없는 도시(rk4_ready false: 시트 전용·도로망 없음) — RK4 null, 골목길 = 골목 전부.
 *   'pending' — RK4를 모르는(rk4Of null) 골목 바운더리가 missing개 — 총 연장 RK4 = 아는 것만 더한 부분 합(나머지 RK4는 골목길에
 *     들어 있음), 하나도 모르면 RK4 null(골목길 = 골목 전부). 완료는 센 값으로 나눔.
 *   'ok' — 모든 골목 바운더리의 RK4를 앎(missing 0).
 * 51차: rk4_ready false여도 rk4_length_m(txt·매칭으로 나눔)이 있는 골목 바운더리가 하나라도 있으면 'none'이 아니다.
 * 56차: SHP 속성 출처(length_src 'attr') 골목 바운더리는 RK4 = rk4_length_m, 골목 = alley_length_m(있으면 그대로, 없으면 연장 − RK4) —
 *   완료 행도 같은 값으로 나눈다. 속성 골목 + RK4가 전체와 다르면(attrOff) 세 부분 합이 큰 숫자와 달라진다 → attrOff = 그런 바운더리 수
 *   (화면이 '바운더리 합 기준'처럼 적고 툴팁으로 SHP 값이 안 맞는다고 알린다).
 */
/** 119차-2(「RK4는 따로 보여 주기」): RK4 조사 연장 — 완료 연장·진행률과 따로 보이는 숫자(더하지 않는다). 골목 바운더리만:
 * 완료 = kpiSplit 완료 RK4와 같은 값(속성 RK4 없음 → 연장 − 골목, 그 밖 rk4Of, 모르면 센 done_rk4_m), 미완료 = 엔진이 센 done_rk4_m(현장 조사자 포함).
 * 메인도로는 0. 서버 app_overview·api_summary rk4_m과 같은 규칙. */
export function rk4SurveyOf(b) {
  if (b.kind === 'main') return 0;
  const len = b.length_m ?? 0;
  const counted = Math.max(0, Math.min(b.done_rk4_m ?? 0, len));
  if (b.status !== '완료') return counted;
  if (b.length_src === 'attr' && b.rk4_length_m == null && b.alley_length_m != null) return Math.max(0, len - b.alley_length_m);
  return rk4Of(b) ?? counted;
}

export function kpiSplit(dash) {
  const cityTotal = dash.total_src === '시트' || dash.total_m != null || !!dash.has_city_total;
  if (!dash.boundaries?.length) return { mode: 'empty', cityTotal };
  const total = { main_m: 0, rk4_m: 0, alley_m: 0 };
  const done = { main_m: 0, rk4_m: 0, alley_m: 0 };
  let missing = 0;
  let known = 0;
  let sameSrc = 0; // rk4_length_m이 있는 골목 수 — 도로망이 없어도(rk4_ready false) 이것으로 나눌 수 있다
  let attrOffN = 0;
  let rk4Survey = 0;
  for (const b of dash.boundaries ?? []) {
    const len = b.length_m ?? 0;
    const doneM = cityDoneOf(b);
    rk4Survey += rk4SurveyOf(b);
    if (b.kind === 'main') {
      total.main_m += len;
      done.main_m += doneM;
      continue;
    }
    // 56차 리뷰 M2: 속성 골목만 고르고 RK4는 (없음)이면 RK4 = 전체 − 골목(엔진 RK4와 섞지 않음, 합은 늘 맞음)
    const attrNoRk4 = b.length_src === 'attr' && b.rk4_length_m == null && b.alley_length_m != null;
    const rt = attrNoRk4 ? Math.max(0, len - b.alley_length_m) : rk4Of(b);
    if (rt == null) missing++;
    else known++;
    if (b.rk4_length_m != null || attrNoRk4) sameSrc++;
    // 56차: 속성 골목길 값은 그대로(연장 − RK4로 맞추지 않는다)
    const alleyAttr = b.length_src === 'attr' && b.alley_length_m != null ? b.alley_length_m : null;
    if (alleyAttr != null && !attrNoRk4 && attrOff(len, rt, alleyAttr)) attrOffN++;
    total.rk4_m += rt ?? 0;
    total.alley_m += alleyAttr ?? len - (rt ?? 0);
    const dr = b.status === '완료' && rt != null ? rt : Math.min(b.done_rk4_m ?? 0, doneM);
    done.rk4_m += dr;
    done.alley_m += b.status === '완료' && alleyAttr != null ? alleyAttr : doneM - dr;
  }
  for (const p of [total, done]) p.alley_m = Math.max(0, p.alley_m); // 부동소수점 잡음
  if (dash.rk4_ready === false && sameSrc === 0) {
    for (const p of [total, done]) [p.alley_m, p.rk4_m] = [p.alley_m + p.rk4_m, null];
    return { mode: 'none', total, done, cityTotal, missing: 0, attrOff: attrOffN, rk4_survey_m: null };
  }
  if (missing && !known) total.rk4_m = null; // 모르는 RK4는 0으로 셌으니 골목길 = 골목 전부
  return { mode: missing ? 'pending' : 'ok', total, done, cityTotal, missing, attrOff: attrOffN, rk4_survey_m: rk4Survey };
}

/** 51차: 골목 바운더리 RK4(m) = rk4_length_m(연장과 같은 출처) ?? rk4_total_m(엔진 배정), 연장을 넘지 않게. 둘 다 없으면 null. */
export function rk4Of(b) {
  const v = b.rk4_length_m ?? b.rk4_total_m;
  return v == null ? null : Math.min(v, b.length_m ?? 0);
}

/** [전체]: 도시마다 kpiSplit — RK4를 나눌 수 있는 도시('ok'·'pending')만 더하고 빠진 도시 수(left). 하나도 없으면 mode 'empty'.
 * 더한 도시 중 하나라도 도시 총 연장 기준이면 cityTotal(바운더리 합 기준). 51차: RK4 = 아는 도시만 더한 부분 합(모두 모르면 null),
 * missing = 도시들의 RK4 모르는 골목 바운더리 수 합. */
export function kpiSplitOverview(rows) {
  const parts = rows.map(kpiSplit).filter((s) => s.mode === 'ok' || s.mode === 'pending');
  const left = rows.length - parts.length;
  if (!parts.length) return { mode: 'empty', left, cityTotal: false };
  const add = (k) => {
    const out = { main_m: 0, rk4_m: 0, alley_m: 0 };
    let anyKnown = false;
    for (const s of parts) {
      out.main_m += s[k].main_m;
      out.alley_m += s[k].alley_m; // RK4 null인 도시는 골목길에 이미 전부 들어 있다
      if (s[k].rk4_m != null) {
        anyKnown = true;
        out.rk4_m += s[k].rk4_m;
      }
    }
    if (!anyKnown) out.rk4_m = null;
    return out;
  };
  return { mode: parts.some((s) => s.mode === 'pending') ? 'pending' : 'ok', total: add('total'), done: add('done'), left,
    cityTotal: parts.some((s) => s.cityTotal), missing: parts.reduce((n, s) => n + (s.missing ?? 0), 0),
    attrOff: parts.reduce((n, s) => n + (s.attrOff ?? 0), 0), rk4_survey_m: parts.reduce((n, s) => n + (s.rk4_survey_m ?? 0), 0) };
}

/** 부분(m) → km 글자 {main_m, rk4_m, alley_m}(rk4 null은 null). 골목길이 반올림 차이를 받아 세 글자 합 = km(세 부분 합). */
export function splitKm(parts) {
  const c = (m) => Math.round(roundHalfAwayFromZero(m / 1000, 2) * 100);
  const all = c(parts.main_m + (parts.rk4_m ?? 0) + parts.alley_m);
  const main = c(parts.main_m);
  const rk4 = parts.rk4_m == null ? 0 : c(parts.rk4_m);
  return {
    main_m: KM_FMT.format(main / 100),
    rk4_m: parts.rk4_m == null ? null : KM_FMT.format(rk4 / 100),
    alley_m: KM_FMT.format(Math.max(0, all - main - rk4) / 100),
  };
}
