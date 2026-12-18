// 62차(사용자 "조사 바운더리 내려받기 선택해서 일괄로 받을 수 있게 해줘. 조사자별로 진행예정 바운더리 내려받기. 전체 내려받기도 해주고
// 전체 내려받기는 조사자별로 폴더 정리되어서 저장되게 해줘"): 현황 머리줄(.assign-bar)에 [진행예정 내려받기]·[전체 내려받기] + 고른 게
// 있으면 "N개 선택 · [선택 내려받기] [선택 해제]" 줄. 고르기 = 28차 편집의 체크박스와 **같은 선택**(boundary_edit selectionOf) —
// 편집이 아닐 때도 같은 칸을 보여 줄 뿐이라 칸이 둘이 되지 않는다(편집을 끝내면 고른 것이 비는 28차 규칙도 그대로).
// 한 개면 ID 클릭과 같은 길(list.js download — 저장 폴더). 두 개 이상이면 zip 하나(42차) → 브라우저 다운로드 폴더.
// 올린 txt는 52차 txt_texts로 묶어 받고(54차 meta 인코딩으로 원래 바이트로 되살림, 못 하면 그 파일만 asset_get), 없으면 폴리곤으로 만든다.
// 88차: 올린 txt가 없으면 엔진 링크 txt(txt_auto/ — ID 클릭과 같은 고르기, 낡았거나 못 받으면 실패가 아니라 폴리곤만).
// 못 받은 것은 이름·이유 대화상자 → [실패한 것만 다시 받기] / [M개만 받기] / [취소] — 사용자가 고르기 전엔 zip을 만들지 않는다.
import { call, callBytes } from '../api.js';
import { fetchTxtTexts, txtRetryable } from '../lib/txtfetch.js';
import { boundaryTxt, boundaryTxtAuto } from '../lib/mapgeo.js';
import { POLY_ONLY_NOTE } from '../lib/txtfile.js';
import { zipStore } from '../lib/zip.js';
import { bulkItems, bulkScope, bulkZipName, canBulk, pendingCounts, encodeLike, bulkFailText, ymd, selectLabel, zipEntries } from '../lib/bulktxt.js';
import { mainShpFiles } from '../lib/mainshp.js';
import { el, button, askDialog, notice } from './dom.js';
import { saveFile } from './savedir.js';
import { selectionOf } from './boundary_edit.js';
import { apiErrorText } from './errors.js';
import { shpButton } from './shpdownload.js';

const kindOf = (b) => b.kind ?? 'alley';
const ALL = '\u0000all';

/** 고른 바운더리(두 표 모두, dash 순서). */
export function selectedBoundaries(boundaries) {
  return boundaries.filter((b) => selectionOf(kindOf(b)).has(b.bid));
}

export function clearSelection() {
  selectionOf('main').clear();
  selectionOf('alley').clear();
}

let busy = false;
let progress = null; // 다시 그려도 같은 노드(받는 동안 글이 이어진다)
let progressText = '';
function progressNode() {
  if (!progress) {
    progress = el('span', 'bulk-progress');
    progress.setAttribute('role', 'status');
  }
  progress.textContent = progressText;
  return progress;
}
const show = (t) => {
  progressText = t;
  if (progress) progress.textContent = t;
};
/** 지금 받는 중 글(테스트·e2e용). */
export const bulkProgress = () => progressText;

const callReason = (e) => (e?.code === 'drive_busy' ? 'rate_limited' : e?.code ?? 'drive_error');
export const bulkRetryable = (reason) => !['no_polygon', 'no_members', 'shp_error'].includes(reason) && txtRetryable(reason);

/**
 * items(bulkItems) → {got: Map(경로 → 글|바이트|링크 SHP 파일 배열), failed: Map(경로 → 이유)}.
 * deps = {cityId, call, callBytes, onProgress(받음+실패, 전체), all(그 도시 바운더리 — 81차 링크 SHP 칸 되짚기), shps(테스트용)}.
 * 같은 경로는 bulkItems가 이미 겹치지 않게 했다.
 */
export async function collectTxts(items, { cityId, call: c, callBytes: cb, onProgress = () => {}, all = [], shps = mainShpFiles }) {
  const got = new Map();
  const failed = new Map();
  const polyOnly = new Set(); // 88차: 폴리곤만 담은 txt(경로) — 끝 대화상자 한 줄
  const total = items.length;
  const shp = items.filter((i) => i.shp);
  if (shp.length) {
    const r = await shps(cityId, all, shp.map((i) => i.b), { call: c, callBytes: cb });
    for (const it of shp) {
      const v = r.get(it.b.bid);
      if (v?.files) got.set(it.path, v.files);
      else failed.set(it.path, v?.fail ?? 'shp_error');
    }
    onProgress(got.size + failed.size, total);
  }
  for (const it of items) {
    if (it.file || it.shp) continue;
    try {
      got.set(it.path, boundaryTxt(it.b.polygon ?? []));
      polyOnly.add(it.path);
    } catch {
      failed.set(it.path, 'no_polygon');
    }
  }
  for (const kind of ['boundary_txt_auto', 'boundary_main_txt_auto']) {
    const mine = items.filter((i) => i.file?.kind === kind);
    if (!mine.length) continue;
    const base = got.size + failed.size;
    let r = null;
    try {
      r = await fetchTxtTexts(c, cityId, kind, mine.map((i) => i.file.name), { onProgress: (d) => onProgress(base + d, total) });
    } catch {} // 못 받으면 폴리곤만(엔진 txt는 덤 — 받기를 막지 않는다)
    for (const it of mine) {
      try {
        const t = boundaryTxtAuto(it.b.polygon ?? [], r?.texts.get(it.file.name) ?? null);
        got.set(it.path, t.text);
        if (!t.links) polyOnly.add(it.path);
      } catch {
        failed.set(it.path, 'no_polygon');
      }
    }
  }
  for (const kind of ['boundary_txt', 'boundary_main_txt']) {
    const mine = items.filter((i) => i.file?.kind === kind);
    if (!mine.length) continue;
    const base = got.size + failed.size;
    const r = await fetchTxtTexts(c, cityId, kind, mine.map((i) => i.file.name), { onProgress: (d) => onProgress(base + d, total) });
    for (const it of mine) {
      const n = it.file.name;
      if (!r.texts.has(n)) {
        failed.set(it.path, r.failed.get(n) ?? 'drive_error');
        continue;
      }
      const bytes = encodeLike(r.texts.get(n), r.meta.get(n));
      if (bytes) {
        got.set(it.path, bytes);
        continue;
      }
      try {
        got.set(it.path, new Uint8Array(await cb('asset_get', { city_id: cityId, kind, name: n }, { timeout: 60_000 })));
      } catch (e) {
        failed.set(it.path, callReason(e));
      }
    }
  }
  onProgress(total, total);
  return { got, failed, polyOnly };
}

/** 못 받은 것 대화상자 → 'retry' | 'go' | null. */
function askFailed(total, got, failed) {
  const list = el('ul', 'bulk-fail-list');
  for (const [path, why] of [...failed].sort((a, b) => a[0].localeCompare(b[0]))) list.append(el('li', null, `${path} — ${bulkFailText(why)}`));
  const canRetry = [...failed.values()].some(bulkRetryable);
  const buttons = [
    ...(canRetry ? [['실패한 것만 다시 받기', 'retry', 'btn']] : []),
    ...(got.size ? [[`${got.size}개만 받기`, 'go', 'btn primary']] : []),
    ['취소', null, 'btn'],
  ];
  const q = got.size ? `${total}개 중 ${got.size}개만 받을까요?` : `${total}개 모두 받지 못했습니다`;
  return askDialog(q, buttons, [`${failed.size}개를 받지 못했습니다`, list], 'notice notice-error bulk-fail', got.size ? 'go' : null, 'alertdialog');
}

/**
 * boundaries를 받는다. label = zip 이름 가운데(예: '바운더리_선택'), byAssignee = 조사자별 폴더, single(b, file) = 한 개일 때 ID 클릭 길
 * (성공이면 true). onSaved = 받기에 성공한 바로 뒤(77차: 고른 것 비우기 — 실패·취소면 안 부른다). deps는 테스트용(기본 = 진짜).
 */
export async function bulkDownload(dash, boundaries, { label, byAssignee = false, single, rerender = () => {}, onSaved = () => {} }, deps = {}) {
  if (busy) return;
  const d = { call, callBytes, save: saveFile, ask: askFailed, note: notice, ...deps };
  busy = true;
  rerender();
  try {
    show('txt 목록 확인 중');
    let lists;
    try {
      lists = await d.call('txt_files', { city_id: dash.city_id }, { timeout: 60_000 });
    } catch (e) {
      show('');
      return await d.note('내려받지 못했습니다', `txt 목록을 불러오지 못했습니다 — ${apiErrorText(e, { fallback: '다시 시도하세요' })}`, { error: true });
    }
    const items = bulkItems(boundaries, lists, byAssignee);
    if (!items.length) {
      show('');
      return await d.note('내려받을 바운더리가 없습니다', '조건에 맞는 바운더리가 없습니다');
    }
    if (items.length === 1 && single) {
      show('');
      if (await single(items[0].b, items[0].file)) onSaved();
      return;
    }
    const onProgress = (i, n) => show(`txt 받는 중 ${i}/${n}`);
    const opts = { cityId: dash.city_id, call: d.call, callBytes: d.callBytes, onProgress, all: dash.boundaries ?? boundaries, ...(d.shps && { shps: d.shps }) };
    const { got, failed, polyOnly } = await collectTxts(items, opts);
    while (failed.size) {
      show('');
      const a = await d.ask(items.length, got, failed);
      if (a === 'go') break;
      if (a !== 'retry') return;
      const again = items.filter((i) => bulkRetryable(failed.get(i.path)));
      const r = await collectTxts(again, opts);
      for (const i of again) failed.delete(i.path);
      for (const [p, v] of r.got) got.set(p, v);
      for (const [p, v] of r.failed) failed.set(p, v);
      for (const p of r.polyOnly) polyOnly.add(p);
    }
    show('zip 만드는 중');
    const entries = items.filter((i) => got.has(i.path)).flatMap((i) => zipEntries(i.path, got.get(i.path)));
    const nShp = items.filter((i) => i.shp && got.has(i.path)).length;
    const nTxt = items.filter((i) => !i.shp && got.has(i.path)).length;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const city = dash.cities?.find((c) => c.id === dash.city_id)?.name;
    const name = bulkZipName(city, label, ymd(dash));
    await d.save(null, name, zipStore(entries), 'application/zip');
    show('');
    onSaved();
    rerender(); // 고른 것을 비운 표를 대화상자 뒤에 바로
    const what = nShp ? `${nTxt ? `txt ${nTxt}개 · ` : ''}링크 SHP ${nShp}개(묶음마다 폴더)` : `txt ${nTxt}개`;
    const nPoly = items.filter((i) => polyOnly.has(i.path) && got.has(i.path)).length;
    const polyLine = nPoly ? [`폴리곤만 담은 txt ${nPoly}개 — ${POLY_ONLY_NOTE}`] : [];
    const done = `${name} — ${what}를 다운로드 폴더에 zip으로 받았습니다`;
    await d.note('내려받았습니다', polyLine.length ? [done, ...polyLine] : done);
  } finally {
    busy = false;
    show('');
    rerender();
  }
}

/** 조사자별 진행예정: 조사자(개수) 고르기 + [모든 조사자(조사자별 폴더)]. → 이름 | ALL | null. */
function pickSurveyor(counts) {
  const buttons = [...counts.map(({ name, count }) => [`${name} ${count}개`, name, 'btn']), ['모든 조사자 (조사자별 폴더)', ALL, 'btn primary'], ['취소', null, 'btn']];
  return askDialog('조사자별 진행예정 내려받기', buttons, '진행예정 바운더리의 txt를 받습니다', 'notice bulk-pick');
}

/**
 * 머리줄에 붙일 것들: 받는 중 글 · [진행예정 내려받기](관리자 = 조사자 고르기, 조사자 = 자기 것) · [전체 내려받기](관리자).
 * 고른 것 단추는 77차부터 서랍 탭 줄(selectTools).
 * single(b, file) = ID 클릭 길(list.js).
 */
export function bulkTools(dash, { single, rerender }) {
  const me = dash.me ?? {};
  const bs = dash.boundaries ?? [];
  const out = [progressNode()];
  const run = (rows, label, byAssignee) => bulkDownload(dash, rows, { label, byAssignee, single, rerender });
  if (me.is_admin || me.is_viewer) { // 171차 열람자도
    const pend = button('조사자별 진행예정 내려받기', async () => {
      const counts = pendingCounts(bs);
      if (!counts.length) return notice('진행예정 바운더리가 없습니다', '조사자에게 배정된 진행예정 바운더리가 없습니다');
      const who = await pickSurveyor(counts);
      if (who === ALL) return run(bulkScope(bs, 'pending_all'), '조사자별_진행예정', true);
      if (who && canBulk(me, 'pending', who)) return run(bulkScope(bs, 'pending', who), `${who}_진행예정`, false);
    }, 'btn bulk-pending');
    const all = button('전체 내려받기', () => canBulk(me, 'all') && run(bs, '바운더리_전체', true), 'btn bulk-all');
    all.title = 'zip 하나 — 조사자별 폴더(배정 없음 = 미배정/, 메인도로 = 메인도로/{조사자}/)';
    out.push(pend, all, shpButton(dash)); // 12-18 종류·상태 골라 바운더리 SHP
  } else if (me.is_surveyor) {
    const mine = bulkScope(bs, 'pending', me.name);
    const pend = button(`내 진행예정 내려받기 ${mine.length}개`, () => canBulk(me, 'pending', me.name) && run(bulkScope(dash.boundaries ?? [], 'pending', me.name), `${me.name}_진행예정`, false), 'btn bulk-pending');
    pend.disabled = mine.length === 0;
    out.push(pend);
  }
  for (const b of out) if (b.tagName === 'BUTTON') b.disabled ||= busy;
  return out;
}

/**
 * 77차(사용자 "일일 조사 거리 옆에 선택 받기 선택 해제 버튼 만들어서 고정시켜 주면 되겠네"): 서랍 탭 줄 [일일 조사거리] 바로 뒤에
 * 늘 있는 [선택 내려받기 (N)]·[선택 해제] — 고정 자리라 고르고 풀어도 아무것도 움직이지 않는다(고른 게 없으면 꺼짐).
 * 지금 탭(main.js가 setSelectKind로 알림 — 메인도로 'main' / 골목길 'alley' / 그 밖 null)의 표에서 고른 것에만. 다른 탭이면 꺼짐.
 * 노드는 하나(main.js가 화면을 통째로 다시 그려도 같은 노드를 새 탭 줄에 옮겨 붙인다 — 받는 중 상태·id 그대로).
 * 받기에 성공하면 그 표의 고른 것을 비운다(실패·취소면 그대로). ctx = list.js render마다 setSelectCtx({dash, single, rerender, assignee(kind)}) —
 * assignee = 그 표의 조사자 거르기 값(있으면 zip 이름 {도시}_{조사자}_txt_{날짜}.zip).
 */
let selKind = null;
let selCtx = null;
let selNodes = null;

const picked = (kind) => (kind && selCtx ? selectedBoundaries(selCtx.dash.boundaries ?? []).filter((b) => kindOf(b) === kind) : []);

/** 탭 줄에 붙일 노드(늘 같은 것). */
export function selectTools() {
  if (!selNodes) {
    const wrap = el('div', 'sel-tools');
    const go = button('', () => {
      const kind = selKind;
      const rows = picked(kind);
      if (!rows.length || !selCtx) return;
      const { dash, single, rerender, assignee } = selCtx;
      return bulkDownload(dash, rows, { label: selectLabel(assignee?.(kind) ?? ''), byAssignee: false, single, rerender, onSaved: () => selectionOf(kind).clear() });
    }, 'btn sm primary sel-dl');
    go.id = 'sel-dl';
    const clear = button('선택 해제', () => {
      if (!selKind) return;
      selectionOf(selKind).clear();
      selCtx?.rerender();
    }, 'btn sm sel-clear');
    clear.id = 'sel-clear';
    wrap.append(go, clear);
    selNodes = { wrap, go, clear };
  }
  syncSelect();
  return selNodes.wrap;
}

/** list.js render마다 — 고른 것·받는 중이 바뀌면 단추 글·꺼짐을 맞춘다. */
export function setSelectCtx(ctx) {
  selCtx = ctx;
  syncSelect();
}

/** main.js 탭 표시가 바뀔 때 — 'main' | 'alley' | null. */
export function setSelectKind(kind) {
  selKind = kind ?? null;
  syncSelect();
}

function syncSelect() {
  if (!selNodes) return;
  const n = picked(selKind).length;
  const { go, clear } = selNodes;
  go.textContent = `선택 내려받기 (${n})`;
  go.disabled = clear.disabled = busy || n === 0;
  const where = selKind === 'main' ? '메인도로' : selKind === 'alley' ? '골목길' : null;
  go.title = where ? `${where} 표에서 고른 것 — 한 개면 txt, 여러 개면 zip` : '메인도로·골목길 탭에서 고른 것을 받습니다';
}
