// 바운더리 가져오기 검사 — 새 SHP 행 + (선택) KSA txt + (선택) 링크 데이터 → 넣을 행·문제 목록. 순수 함수.
import { parseKsaTxt } from './ksatxt.js';
import { sumLengthM } from './links.js';
import { matchLength, assignAlley, SURVEY_ROAD_K } from './linkmatch.js';
import { attrMeters, attrOff } from './attrlen.js';

/**
 * 연장 우선순위(56차, 사용자 2026-11-10 "3번 방법을 제일 우선 순위로"): ① 바운더리 SHP DBF 속성('attr' — 가져오기에서 고른 전체·RK4·골목길
 * 칸, attrUnit km|m) ② txt 오프셋 합('txt' — KSA가 실제로 고른 링크) ③ 링크 SHP 도형 매칭('geom') ④ 없음(length 0, length_src null +
 * problem no_length). 예전 마지막 순위 SUM_LEN은 ①로 옮겼다(고르기가 SUM_LEN을 전체로 짐작) — 따로 떨어지는 순위는 없다.
 * attr = 행의 attr.total(m로 바꾼 값)이 0보다 크면: length_m = 전체, rk4_length_m = RK4 칸(안 골랐거나 빈칸이면 null), alley_length_m =
 * 골목길 칸(그대로, 없으면 null). link_count는 아래 순위(txt·도형)로 구한 그대로(속성엔 링크 수가 없다). 메인(endpoints)은 전체만 — RK4 0, 골목 null.
 * 0은 값으로 받지 않는다 — 매칭 0개(다른 도시 링크 SHP 등), 속성 전체 빈칸·0은 "출처 없음"으로 다음 순위로.
 * txt(51차 보정 4, 사용자 2026-11-09 "바운더리 txt가 있으면 그 파일에 있는 연장을 사용하면 돼") = 그 txt에 적힌 링크 LINK_LEN 합
 * 그대로 — 등급·LINK_K 거르기 없음(links.raw — withGrades 전 길이), 같은 오프셋은 한 번, link_count = 오프셋 수. 오프셋이 있으면(개수 > 0,
 * bad_offsets 아님) 'txt'. 오프셋 0개(빈 txt)면 다음 순위(match). 메인(endpoints) txt는 예외 — 걸러진 links(메인 등급만) 그대로(리뷰 I1).
 * match(보정 4 "shp이 있으면 그 안에 들어오는 Road_k 4~9 링크들만 중복 없이") = 골목은 이번 SHP 바운더리 전부를 엔진 assign_links처럼
 * 한 번에 배정(assignAlley — bid 순으로 앞 바운더리가 가져감, 링크는 한 번만; txt 바운더리 폴리곤도 순서에 낀다), 메인은 예전처럼 끝점 규칙.
 * txt는 링크 데이터가 없어도 항상 읽어 깨졌으면 bad_txt. 오프셋이 링크 범위 밖이면 bad_offsets(도로망 버전이 다른 txt)
 * — 둘 다 문제로 알리고 다음 순위로.
 * 폴리곤은 항상 SHP 것. txt만 있고 SHP에 없는 id는 행을 만들지 않는다(txt_only). 같은 id 두 번째부터는 dup_id,
 * 빈 id(SRC_FILE 빈칸)는 no_id로 뺀다. readPolygons의 skipped(빈 도형)는 empty_shape — 행은 없고, removed에도 넣지 않는다.
 *
 * @param {{shpRows: {id, rings, sum_len}[], skipped?: {id, reason}[], txts: Map<string, string>,
 *          linkLengths: Float64Array|null, links?: {ends, len, ok}|null, existing: string[]}} input
 *          linkLengths가 없으면 links.len을 쓴다. matchK = 매칭에 쓸 ROAD_K(기본 골목 4~9 — 메인도로 바운더리 SHP는
 *          메인 등급, 5차 B). endpoints: true = 메인 규칙(처음·끝 점 둘 다 안), 기본은 골목 규칙(길이 2/3 이상 안, 47차).
 * 51차 rk4_length_m = length_m과 같은 출처에서 ROAD_K 4만: txt = 그 txt 링크 중 원래 ROAD_K 4, match = 배정 링크 중 RK4,
 * SUM_LEN·없음 = null(링크별 자료 없음 — 화면은 엔진 rk4_total_m으로), endpoints(메인) = 0.
 * @returns {{rows: {bid, polygon, link_count, length_m, length_src, rk4_length_m, alley_length_m}[], problems: {kind, id, detail}[],
 *            removed: string[], no_txt: number, attr_off: {id, total, rk4, alley}[]}}  no_txt = txt 없는 바운더리 수(문제 아님, 요약용),
 *            attr_off = 속성 골목길 + RK4가 전체와 max(1 m, 0.5 %)보다 다른 행(경고만 — 값은 그대로 쓴다)
 */
export const SRC_ORDER = ['attr', 'txt', 'geom'];
export function importPlan({ shpRows, skipped = [], txts, linkLengths, links = null, existing, matchK, endpoints = false, attrUnit = 'km', lengthSrc = 'attr' }) {
  // 골목 txt만 그대로(withGrades 전 링크). 메인(endpoints)은 txt도 메인 등급만(51차 리뷰 I1 — 골목 링크를 메인에 또 세지 않게)
  const raw = endpoints ? links : links?.raw ?? links;
  const lengths = linkLengths || (raw && raw.len) || null;
  const rows = [];
  const problems = [];
  const ids = new Set();
  const known = new Set(); // SHP에 있던 id (빈 도형 포함) — txt_only·removed 판단용
  let noTxt = 0;

  for (const s of skipped) {
    problems.push({ kind: s.reason || 'empty_shape', id: s.id, detail: '' });
    known.add(s.id);
  }

  const kept = [];
  for (const r of shpRows) {
    if (!r.id) {
      problems.push({ kind: 'no_id', id: '', detail: '' });
      continue;
    }
    if (ids.has(r.id)) {
      problems.push({ kind: 'dup_id', id: r.id, detail: '' });
      continue;
    }
    ids.add(r.id);
    known.add(r.id);
    let picked = null;
    const text = txts.get(r.id);
    if (text === undefined) noTxt++;
    else {
      let offsets = null;
      try {
        offsets = parseKsaTxt(text).offsets;
      } catch {
        problems.push({ kind: 'bad_txt', id: r.id, detail: '' });
      }
      if (offsets && lengths) {
        const t = sumLengthM(lengths, offsets, raw?.roadK ?? null);
        if (t.bad.length) problems.push({ kind: 'bad_offsets', id: r.id, detail: t.bad.slice(0, 10).join(', ') + (t.bad.length > 10 ? ` 외 ${t.bad.length - 10}개` : '') });
        else if (offsets.length > 0) picked = { link_count: endpoints && raw?.roadK ? offsets.filter((o) => raw.roadK[o]).length : t.count, length_m: t.length_m, length_src: 'txt', rk4_length_m: raw?.roadK ? t.by_k[4] ?? 0 : null };
      }
    }
    kept.push({ r, picked });
  }

  // 12-12(사용자 「뭘로 계산할지 3 보기 중 고를 수 있게」): lengthSrc = 먼저 쓸 출처('attr'|'txt'|'geom'). 그 값이 없는 바운더리만
  // 나머지를 원래 순서(attr → txt → geom)로 — 0 km 행이 조용히 생기지 않게. 도형 배정은 필요할 때 한 번만(이번 SHP 바운더리 전부 bid 순).
  const order = [lengthSrc, ...SRC_ORDER.filter((s) => s !== lengthSrc)];
  let assigned;
  const geomOf = (r) => {
    if (!links) return null;
    if (assigned === undefined) assigned = endpoints ? null : assignAlley(kept.map(({ r: x }) => ({ bid: x.id, rings: x.rings })), links, matchK ?? SURVEY_ROAD_K);
    const m = assigned ? assigned.get(r.id) : matchLength(r.rings, links, matchK, { endpoints });
    return m && m.count > 0 && m.length_m > 0 ? { link_count: m.count, length_m: m.length_m, length_src: 'geom', rk4_length_m: m.by_k?.[4] ?? 0 } : null;
  };
  const attrOffRows = [];
  for (const { r, picked: txtPick } of kept) {
    let picked = null;
    for (const src of order) {
      if (src === 'txt') picked = txtPick;
      else if (src === 'geom') picked = geomOf(r);
      else {
        const at = attrMeters(r.attr, attrUnit);
        if (at?.total > 0) { // 속성엔 링크 수가 없다 — txt·도형으로 구한 수
          picked = { link_count: (txtPick ?? geomOf(r))?.link_count ?? 0, length_m: at.total, length_src: 'attr', rk4_length_m: at.rk4, alley_length_m: at.alley };
          if (!endpoints && attrOff(at.total, at.rk4, at.alley)) attrOffRows.push({ id: r.id, total: at.total, rk4: at.rk4, alley: at.alley });
        }
      }
      if (picked) break;
    }
    if (!picked) {
      problems.push({ kind: 'no_length', id: r.id, detail: '' });
      picked = { link_count: 0, length_m: 0, length_src: null, rk4_length_m: null };
    }
    picked.alley_length_m ??= null;
    if (endpoints) [picked.rk4_length_m, picked.alley_length_m] = [0, null]; // 메인도로 바운더리 = 전체만, RK4 몫 없음
    rows.push({ bid: r.id, polygon: r.rings, ...picked });
  }

  for (const id of txts.keys()) if (!known.has(id)) problems.push({ kind: 'txt_only', id, detail: '' });
  const removed = existing.filter((id) => !known.has(id));
  return { rows, problems, removed, no_txt: noTxt, attr_off: attrOffRows };
}

/**
 * 24차 "새 바운더리만 추가": 그 도시에 이미 있는 bid(allBids — 대소문자 무시, 종류 무관, 16차 이름 규칙과 같게)는 rows·problems에서
 * 빼고 removed도 비운다(기존 것은 하나도 안 건드림). kept = 이번 SHP 행 중 이미 있어 그대로 두는 수. 메인 단위도 같은 모양
 * ({rows, problems})으로 넣어 쓴다.
 */
export function addOnlyPlan(plan, allBids) {
  const had = new Set(allBids.map((b) => b.toLowerCase()));
  const old = (id) => !!id && had.has(id.toLowerCase());
  return { ...plan, rows: plan.rows.filter((r) => !old(r.bid)), problems: plan.problems.filter((p) => !old(p.id)), removed: [], kept: plan.rows.filter((r) => old(r.bid)).length };
}

export const mainBid = (id) => (id.startsWith('M-') ? id : `M-${id}`);
const stem = (name) => (name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name);

/**
 * 25차 "고른 항목만": 올릴 파일 목록. 고르지 않은 항목(null·빈 배열)은 파일이 하나도 안 나간다.
 * bnd·link·mainBnd = SHP 묶음 파일들(안 고르면 null), txts·mainTxts = txt 파일들, ksa = [{name, file}].
 * saveBids·saveMain = 이번에 저장하는 골목·메인 bid(Set) — 그 SHP를 안 골랐으면 null.
 * txt: SHP를 골랐으면 onlySaved(새 바운더리만 추가 — 기본, 33차 시트 도시도)일 땐 저장하는 bid 것만, 전체 다시 맞추기·새 도시는 전부(예전 그대로).
 *      SHP를 안 골랐으면 지금 도시의 bid(alleyBids·mainBids, 대소문자 무시)와 맞는 것만 — 안 맞는 이름은 txtUnknown(안 올림).
 * createOnly(24차) = 새 바운더리만 추가에서 링크 SHP·KSA 도로망 말고 전부 — Drive에 이미 있으면 덮지 않는다.
 * → {files: [{kind, name, file, createOnly}], txtUnknown: [txt 이름]}
 */
export function uploadPlan({ addOnly = false, onlySaved = addOnly, bnd = null, txts = [], link = null, ksa = [], mainBnd = null, mainTxts = [], saveBids = null, saveMain = null, alleyBids = [], mainBids = [] }) {
  const txtUnknown = [];
  const pickTxt = (list, save, have, toBid) => {
    const known = new Set(have.map((b) => b.toLowerCase()));
    return list.filter((f) => {
      const bid = toBid(stem(f.name));
      if (save) return !onlySaved || save.has(bid);
      if (known.has(bid.toLowerCase())) return true;
      txtUnknown.push(f.name);
      return false;
    });
  };
  const of = (kind, list) => list.map((file) => ({ kind, name: file.name, file }));
  const files = [
    ...of('boundary', bnd ?? []),
    ...of('boundary_txt', pickTxt(txts, saveBids, alleyBids, (s) => s)),
    ...of('network', link ?? []),
    ...of('boundary_main', mainBnd ?? []),
    ...of('boundary_main_txt', pickTxt(mainTxts, saveMain, mainBids, mainBid)),
    ...ksa.map(({ name, file }) => ({ kind: 'network_ksa', name, file })),
  ].map((f) => ({ ...f, createOnly: addOnly && f.kind !== 'network' && f.kind !== 'network_ksa' }));
  return { files, txtUnknown };
}
