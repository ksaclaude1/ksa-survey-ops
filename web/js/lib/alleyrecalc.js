// 47차 [골목길 연장 다시 계산](도시 설정) — 지금 바운더리·링크 SHP로 골목길 연장을 새 규칙(ROAD_K 4~9, 길이 2/3)으로 다시 잰다. 순수 함수.
import { kindFilter, assignAlley } from './linkmatch.js';
import { parseKsaTxt } from './ksatxt.js';
import { sumLengthM } from './links.js';
import { rk4Of } from './format.js'; // KPI와 같은 RK4 규칙

export { rk4Of };

const stem = (n) => n.replace(/\.txt$/i, '').toLowerCase();

/**
 * 리뷰 I1: txt 목록을 믿어도 되는지. txt_files 결과(실패면 error) + 지금 골목 바운더리 → 'error'(목록을 못 읽음 — 멈춘다) ·
 * 'empty'(골목 바운더리는 있는데 txt가 하나도 없음 — 그래도 할지 묻는다) · 'ok'.
 */
export function txtListState({ list, error = null, boundaries }) {
  if (error || !list || !Array.isArray(list.alley)) return 'error';
  const alley = boundaries.some((b) => b.kind !== 'main');
  return alley && list.alley.length === 0 ? 'empty' : 'ok';
}

/** Drive txt 파일 이름 목록 → 다시 계산에서 내용이 필요한 것(지금 골목 바운더리 bid와 맞는 것, 대소문자 무시) [{bid, name}]. */
export function txtToFetch(names, boundaries) {
  const byStem = new Map(names.map((n) => [stem(n), n]));
  return boundaries.filter((b) => b.kind !== 'main' && byStem.has(b.bid.toLowerCase())).map((b) => ({ bid: b.bid, name: byStem.get(b.bid.toLowerCase()) }));
}

/**
 * 51차 진단 (a): txt끼리 겹치는 링크 — 한 링크 오프셋이 두 바운더리 이상의 txt에 있으면 연장 합에 두 번 이상 들어간다.
 * lists = 바운더리마다 오프셋 배열(한 txt 안 중복은 한 번), len = 링크 길이(0 m 링크는 안 센다).
 * → {links: 겹친 링크 수, length_m: 그 링크 길이 합(한 번씩), extra_m: 더 센 길이 Σ len × (바운더리 수 − 1)}
 */
export function txtOverlap(lists, len) {
  const seen = new Map();
  for (const offs of lists) for (const o of new Set(offs)) seen.set(o, (seen.get(o) ?? 0) + 1);
  let links = 0;
  let length_m = 0;
  let extra_m = 0;
  for (const [o, n] of seen) {
    if (n < 2 || !(len[o] > 0)) continue;
    links++;
    length_m += len[o];
    extra_m += len[o] * (n - 1);
  }
  return { links, length_m, extra_m };
}

/** 다시 계산의 도형 배정(골목 바운더리 전부, bid 순 한 번만) — 체크를 바꿔도 같아 모달이 한 번만 잰다(리뷰 M6). */
export function alleyGeo({ boundaries, links, mainRoadK }) {
  const hasMain = boundaries.some((b) => b.kind === 'main');
  const grades = kindFilter(hasMain ? mainRoadK ?? [] : []).alley;
  return assignAlley(boundaries.filter((b) => b.kind !== 'main').map((b) => ({ bid: b.bid, rings: b.polygon })), links, grades);
}

/**
 * 56차: SHP 속성 출처(length_src 'attr')는 건드리지 않는다(다시 올릴 때만 바뀜) — skipped.attr로 세고 합계·출처별엔 그대로 넣는다.
 * 저장 행엔 length_src('txt' | 'geom')·alley_length_m(null)을 같이 — 이제 DB가 출처를 안다. 'sumlen_legacy'(마이그레이션이 옛 SUM_LEN 행에
 * 붙인 표시)와 출처를 모르는(null) 옛 행은 아래처럼 가린다:
 *   txt   = Drive 골목 txt 폴더에 그 bid의 txt가 있음(대소문자 무시) → includeTxt(기본)면 그 txt를 그대로 다시 더한다
 *           (51차 보정 4: 적힌 링크 LINK_LEN 전부 — 등급·LINK_K 거르기 없음, 같은 오프셋은 한 번).
 *           txt 내용(txtTexts: bid 소문자 → 글)이 없거나 깨졌으면 그대로(txtbad) — 52차: 바운더리마다 이유를 txt_bad [{bid, reason}]에
 *           (missing = 못 받음 · bad_txt = 형식 아님 · bad_offsets = 링크 SHP 범위 밖). 오프셋 0개 txt는 가져오기처럼 txt 없는 것(match)으로.
 *   match = txt 없고 link_count > 0 → 다시 잼
 *   shp   = txt 없고 link_count 0인데 연장 > 0(SUM_LEN) → includeShp일 때만 다시 잼
 *   none  = 연장 0 → 다시 잼
 * 다시 재는 매칭(보정 4) = 골목 바운더리 전부(폴리곤 있는 것, txt 바운더리 포함)를 엔진 assign_links처럼 한 번에 배정(assignAlley —
 *   ROAD_K 4~9 − 메인, 길이 2/3, bid 순 앞 바운더리가 가져감, 링크는 한 번만, LINK_K 안 봄)한 그 바운더리 몫.
 * 새로 잰 매칭이 0개면 그대로 둔다(nomatch — 연장을 0으로 지우지 않는다). 폴리곤 없는 바운더리는 nopoly.
 * 골목 등급 = 메인 바운더리가 있으면 4~9 − mainRoadK, 없으면 4~9(가져오기 alleyGradeSet과 같게).
 * 51차: 다시 잰 바운더리(txt·match)는 rk4_length_m(같은 출처의 ROAD_K 4 길이)도 — 연장이 그대로여도 RK4가 달라지면 저장 행에 넣는다.
 *   RK4 합계(before/after_rk4_m)는 KPI와 같게 rk4Of(rk4_length_m ?? rk4_total_m), 둘 다 없는 바운더리 수 = *_missing.
 *   diag(진단, 읽기만): by_k = 다시 계산 뒤 골목 합계의 ROAD_K 1~9 몫(링크별 자료가 없는 바운더리 = other),
 *   txt_k = 읽은 txt 전부의 ROAD_K별 {n: 링크 수, m}(txt에 RK1~3도 들어 있으면 여기서 보인다), txt_m = 그 txt 합,
 *   txt_geo_m = 같은 txt 바운더리를 도형(4~9·2/3·중복 없음)으로 쟀을 때 합 — 나란히 비교용,
 *   overlap = txt끼리 겹친 링크(txtOverlap — 알리기만), by_src = 출처별 {n, m}(txt = txt 파일 있음, match = link_count > 0, shp = 연장만, none = 0).
 * → {rows: 저장할 [{bid, polygon, link_count, length_m, rk4_length_m, alley_length_m, length_src}], changes: 연장이 바뀐 [{bid, from, to, src}], before_m, after_m,
 *    before_rk4_m, after_rk4_m, before_missing, after_missing, rk4_only: RK4만 채우는 행 수,
 *    skipped: {attr, txt, txtbad, shp, nomatch, nopoly}, txt_bad, txt: 다시 셀 수 있는 txt 바운더리 수, diag}
 */
export function alleyRecalcPlan({ boundaries, txtNames, txtTexts = new Map(), links, mainRoadK, includeShp = false, includeTxt = true, geo = null }) {
  const hasMain = boundaries.some((b) => b.kind === 'main');
  const grades = kindFilter(hasMain ? mainRoadK ?? [] : []).alley;
  const txt = new Set(txtNames.map(stem));
  const alley = boundaries.filter((b) => b.kind !== 'main');
  geo ??= alleyGeo({ boundaries, links, mainRoadK }); // 체크와 무관 — 모달은 한 번 재 넘긴다(리뷰 M6)
  const skipped = { attr: 0, txt: 0, txtbad: 0, shp: 0, nomatch: 0, nopoly: 0 };
  const txtBad = [];
  const rows = [];
  const changes = [];
  const lists = [];
  const by_k = { other: 0 };
  const txt_k = {};
  const by_src = { attr: { n: 0, m: 0 }, txt: { n: 0, m: 0 }, match: { n: 0, m: 0 }, shp: { n: 0, m: 0 }, none: { n: 0, m: 0 } };
  const t = { before: 0, after: 0, beforeRk4: 0, afterRk4: 0, beforeMiss: 0, afterMiss: 0, txtM: 0, txtGeo: 0 };
  let txtN = 0;
  let rk4Only = 0;
  for (const b of alley) {
    const old = Number(b.length_m) || 0;
    t.before += old;
    const r0 = rk4Of(b);
    if (r0 == null) t.beforeMiss++;
    else t.beforeRk4 += r0;
    if (b.length_src === 'attr') { // 56차: SHP 속성 연장 — 그대로
      skipped.attr++;
      t.after += old;
      if (r0 == null) t.afterMiss++;
      else t.afterRk4 += r0;
      by_k.other += old;
      by_src.attr.n++;
      by_src.attr.m += old;
      continue;
    }
    let m = null;
    let src = null;
    const key = b.bid.toLowerCase();
    let offsets = null;
    let bad = null;
    if (txt.has(key)) {
      if (!txtTexts.has(key)) bad = 'missing';
      else {
        try {
          offsets = parseKsaTxt(txtTexts.get(key)).offsets;
        } catch {
          bad = 'bad_txt';
        }
      }
    }
    // 52차: 오프셋 0개(폴리곤만 있는 txt)는 가져오기(importPlan)처럼 txt 없는 것으로 — 링크 매칭으로 다시 잰다
    const hasTxt = txt.has(key) && !(offsets && offsets.length === 0);
    if (hasTxt) {
      const s = offsets ? sumLengthM(links.len, offsets, links.roadK) : null;
      if (s?.bad.length) bad = 'bad_offsets';
      if (bad) {
        skipped.txtbad++;
        txtBad.push({ bid: b.bid, reason: bad });
      } else {
        txtN++;
        lists.push(offsets);
        t.txtM += s.length_m;
        t.txtGeo += geo.get(b.bid).length_m;
        for (const o of offsets) {
          const k = (txt_k[links.roadK[o]] ??= { n: 0, m: 0 });
          k.n++;
          k.m += links.len[o];
        }
        if (!includeTxt) skipped.txt++;
        else {
          m = s;
          src = 'txt';
        }
      }
    } else if ((b.length_src === 'sumlen_legacy' || (b.length_src == null && !(b.link_count > 0) && old > 0)) && !includeShp) skipped.shp++;
    else if (!b.polygon?.some((r) => r.length)) skipped.nopoly++;
    else {
      const r = geo.get(b.bid);
      if (!(r.count > 0 && r.length_m > 0)) skipped.nomatch++;
      else {
        m = r;
        src = 'match';
      }
    }
    const next = m ? m.length_m : old;
    const nextRk4 = m ? m.by_k[4] ?? 0 : b.rk4_length_m ?? null;
    if (m && (m.length_m !== old || m.count !== b.link_count || nextRk4 !== (b.rk4_length_m ?? null))) {
      rows.push({ bid: b.bid, polygon: b.polygon, link_count: m.count, length_m: m.length_m, rk4_length_m: nextRk4, alley_length_m: null, length_src: src === 'txt' ? 'txt' : 'geom' });
      if (m.length_m !== old) changes.push({ bid: b.bid, from: old, to: m.length_m, src });
      else rk4Only++;
    }
    t.after += next;
    const r1 = rk4Of({ ...b, length_m: next, rk4_length_m: nextRk4 });
    if (r1 == null) t.afterMiss++;
    else t.afterRk4 += r1;
    if (m) for (const [k, v] of Object.entries(m.by_k)) by_k[k] = (by_k[k] ?? 0) + v;
    else by_k.other += next;
    const kind = hasTxt ? 'txt' : (m ? m.count : b.link_count) > 0 || (!m && b.length_src === 'geom') ? 'match' : next > 0 ? 'shp' : 'none';
    by_src[kind].n++;
    by_src[kind].m += next;
  }
  return {
    rows, changes, before_m: t.before, after_m: t.after, before_rk4_m: t.beforeRk4, after_rk4_m: t.afterRk4,
    before_missing: t.beforeMiss, after_missing: t.afterMiss, rk4_only: rk4Only, skipped, txt_bad: txtBad, txt: txtN,
    diag: { overlap: txtOverlap(lists, links.len), by_k, txt_k, txt_m: t.txtM, txt_geo_m: t.txtGeo, by_src },
  };
}
