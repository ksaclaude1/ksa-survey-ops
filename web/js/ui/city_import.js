// 도시 추가·바운더리 (다시) 가져오기 대화상자 (설계서 §6). 폴더 고르기 → [검사](브라우저가 SHP·txt·링크를 읽어
// importPlan) → 문제 목록 확인 → 확정: city_create → 파일 올리기(asset_sessions + asset_chunk 조각) → boundaries_upsert
// (본문 200 KB 미만·200행 이하씩, lib/chunk.js)
// → (체크했으면) boundaries_delete → (메시를 골랐으면) city_set_total. "메인도로 바운더리" 선택(8차, 기본 '없음')이
// '메시 칸으로 만들기'나 'SHP 넣기'일 때만 파일 뒤에 city_set_main_road_k를 먼저 하고, 메인 단위(lib/mainroad.js meshMainUnits
// 또는 shpMainUnits, bid 'M-…', kind 'main')도 골목길과 같이 boundaries_upsert한다. '없음'이면 메시는 전체 구역 합계에만 쓰고
// 메인 단위는 안 만든다(기존 M- 칸도 안 지움 — 지우려면 아래 "사라지는 메인도로" 체크). 어느 단계에서 멈춰도 그 자리에서 [이어서 하기].
// 메인도로 바운더리 SHP를 따로 넣으면(5차 B) 메인 단위 = 그 폴리곤(bid 'M-' + ID 열 값, 메인 등급 연장) — 메시 칸 대신.
// main.js가 60초마다 #app·#app-header를 다시 그리므로 <dialog>는 document.body에 붙여 그 영향을 안 받는다.
import { el, button, askDialog } from './dom.js';
import { call, callBytes, sendChunk, reportError, errDetail } from '../api.js';
import { UPLOAD_CHUNK_BYTES, UPLOAD_RETRY_MS } from '../config.js';
import { readPolygons, openDbf } from '../lib/shp.js';
import { readLinkShp, meshTotal, kindFilter, shapeStop, endFlags, gradeMask } from '../lib/linkmatch.js';
import { readLineShp, fieldStats, groupValues, cellText, matchLinks, coverMatch, linkGroups, filePattern, convexHull, linkPoints, overlapCount, ID_FIELDS, linkStaleText } from '../lib/linkgroup.js';
import { meshMainUnits } from '../lib/mainroad.js';
import { importPlan, addOnlyPlan, uploadPlan, mainBid } from '../lib/importplan.js';
import { decodeTxt, writeKsaTxt } from '../lib/ksatxt.js';
import { km, distLabel } from '../lib/format.js';
import { ATTR_KEYS, ATTR_LABEL, numericFields, pickUnit, readAttrRows, attrSummary, prefillMapping, prjKind, shpLonLatOk, PRJ_BAD_TEXT, prjMissingText, lenMapValue } from '../lib/attrlen.js';
import { md5Blob } from '../lib/md5.js';
import { splitByBytes, jsonBytes, nextChunkSize, CHUNK_UNIT, MAX_ROW_BYTES } from '../lib/chunk.js';
import { apiErrorText } from './errors.js';
import { compactFromFiles, compactFailText, pickLinkPair } from './linkcompact.js';
import { riyadhToday } from '../lib/days.js';

// 54차: File.text()는 UTF-8만 — 다시 계산(서버 txt_texts)과 같게 UTF-16·BOM도 푼다.
const readTxt = async (f) => decodeTxt(new Uint8Array(await f.arrayBuffer())).text;

const PROBLEM_TEXT = {
  txt_only: 'SHP에 없는 txt',
  txt_unknown: '이 도시에 없는 바운더리의 txt — 안 올림',
  dup_id: '같은 ID가 여러 개',
  bad_txt: 'txt를 읽을 수 없음',
  bad_offsets: 'txt 링크 번호가 링크 SHP 범위 밖',
  no_length: '연장을 구할 수 없음',
  empty_shape: '빈 도형',
  too_big: '도형이 너무 커서 한 번에 저장할 수 없음',
  no_id: 'ID 없음',
  case_mismatch: '시트 바운더리와 대소문자만 다른 ID — 안 넣음',
  main_prefix: 'M-로 시작하는 골목길 ID(메인도로 칸 이름과 겹침)',
  too_long: 'ID가 너무 김(M- 붙여 60자 넘음)',
  ksa_missing: 'KSA 도로망 파일 없음 — 도로망은 안 올림',
  ksa_dup: 'KSA 도로망 같은 이름 파일이 여러 개 — 도로망은 안 올림',
  no_links: '도시 링크에 맞는 링크가 없는 묶음 — 안 넣음',
};
const READ_TEXT = {
  no_field: '필요한 열이 DBF에 없습니다',
  shp_dbf_mismatch: 'SHP와 DBF의 도형 수가 다릅니다',
  bad_shp: 'SHP 파일이 깨져 있습니다',
  not_line_shp: '선(PolyLine) SHP가 아닙니다',
};
// kept = 24차 새 바운더리만 추가에서 Drive에 이미 있어(내용이 달라도) 덮지 않은 파일.
const FILE_STATE = { wait: '대기', md5: '확인 중', up: '올리는 중', done: '완료', skip: '같은 파일 있음', kept: '이미 있음, 그대로 둠', fail: '실패', empty: '빈 파일, 안 올림' };
const FINISHED = new Set(['done', 'skip', 'kept', 'empty']);
const BUNDLE_EXT = ['shp', 'shx', 'dbf', 'prj', 'cpg'];
const ROWS_PER_CALL = 200; // 서버 MAX_BOUNDARY_ROWS(app.ts) — 실제로는 본문 바이트 예산이 먼저 걸린다
const FILES_PER_CALL = 600;
// 파일은 하나씩 — 느린 현장 회선(실측 26 KB/s)에서 여럿을 같이 올리면 대역을 나눠 조각마다 게이트웨이 시간(약 150초)을
// 넘겼다(운영 2026-11-04). 조각 크기는 직전 조각 속도로 약 20초에 맞춘다(nextChunkSize), 512 KiB에서 시작.
const PUT_PARALLEL = 1;
const CHUNK_MIN = Math.min(CHUNK_UNIT, UPLOAD_CHUNK_BYTES);
const CHUNK_FIRST = Math.min(2 * CHUNK_UNIT, UPLOAD_CHUNK_BYTES);
const BAD_NAME = /[/\\:*?"<>|\x00-\x1f]/;

/** 새 도시 이름 검사(서버 cityNameArg와 같은 규칙, name은 trim·NFC를 마친 값) — 틀리면 문구, 맞으면 null.
 * cities = 지금 도시 목록([{name}]). [시트에서 도시 만들기](sheet_city.js)도 같이 쓴다. */
export function cityNameError(name, cities) {
  if (!name) return '도시 이름을 넣어 주세요';
  if (name.length > 30 || BAD_NAME.test(name) || name.endsWith('.')) return '도시 이름에 쓸 수 없는 글자가 있습니다';
  if (cities.some((c) => c.name === name)) return '같은 이름의 도시가 이미 있습니다';
  return null;
}
// KSA 도로망(Plan 4 T4) — 서버 KSA_NAMES(assets.ts)와 같은 네 이름. Drive엔 이 모양 그대로 올린다.
const KSA_NAMES = ['_link.dat', '_vertex.dat', '_linkBound.dat', 'LINK.dbf'];

const extOf = (name) => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');
const stemOf = (path) => (path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : path);
const tick = () => new Promise((r) => setTimeout(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const transient = (e) => e?.code === 'offline' || e?.code === 'timeout' || e?.status >= 500; // 잠깐 끊김·게이트웨이 503 — 자동으로 다시

const DEFAULT_ROAD_K = [1, 2, 3];

/** 고른 파일들 → 같은 폴더·같은 이름끼리 묶은 SHP 묶음 [{label, parts: {shp, shx, dbf, prj, cpg}}] (.shp 있는 것만, 이름순). */
export function shpBundles(files) {
  const groups = new Map();
  for (const f of files) {
    const ext = extOf(f.name);
    if (!BUNDLE_EXT.includes(ext)) continue;
    const label = stemOf(f.webkitRelativePath || f.name);
    const key = label.toLowerCase();
    if (!groups.has(key)) groups.set(key, { label, parts: {} });
    groups.get(key).parts[ext] = f;
  }
  return [...groups.values()].filter((g) => g.parts.shp).sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * 고른 폴더(하위 폴더까지)의 파일들 → KSA 도로망 네 파일. 이름은 대소문자 무시(빈 파일은 없는 것으로).
 * {files: [{name(정해진 모양), file}], missing: [이름], dups: [이름]} — missing·dups가 있으면 files는 빈 배열(도로망만 건너뜀).
 */
export function ksaNetworkFiles(all) {
  const byName = new Map(KSA_NAMES.map((n) => [n.toLowerCase(), []]));
  for (const f of all) if (f.size > 0) byName.get(f.name.toLowerCase())?.push(f);
  const missing = KSA_NAMES.filter((n) => byName.get(n.toLowerCase()).length === 0);
  const dups = KSA_NAMES.filter((n) => byName.get(n.toLowerCase()).length > 1);
  const files = missing.length || dups.length ? [] : KSA_NAMES.map((name) => ({ name, file: byName.get(name.toLowerCase())[0] }));
  return { files, missing, dups };
}

/** KSA 도로망 폴더 칸(선택). state = {picked, files, missing, dups} — 문제는 [검사] 결과의 문제 목록에 나온다. */
function ksaPicker(id) {
  const input = fileInput(id, true);
  const note = el('p', 'field-note');
  const state = { picked: false, files: [], missing: [], dups: [] };
  input.addEventListener('change', () => {
    Object.assign(state, { picked: input.files.length > 0 }, ksaNetworkFiles([...input.files]));
    const bad = [...state.missing.map((n) => `${n} 없음`), ...state.dups.map((n) => `${n} 여러 개`)];
    if (!state.picked) setNote(note, '', false);
    else if (bad.length) setNote(note, `${bad.join(', ')} — 도로망은 건너뜁니다`, true);
    else setNote(note, state.files.map((f) => f.file.webkitRelativePath || f.name).join(' · '), false);
  });
  return { node: field('KSA 도로망 폴더 (선택)', id, input, note), state, input };
}

function fileInput(id, dir, accept) {
  const input = el('input');
  input.type = 'file';
  input.id = id;
  input.multiple = true;
  if (dir) input.webkitdirectory = true;
  if (accept) input.accept = accept;
  return input;
}

function field(label, id, ...children) {
  const wrap = el('div', 'field');
  const lab = el('label', null, label);
  lab.htmlFor = id;
  wrap.append(lab, ...children);
  return wrap;
}

function setNote(note, text, isError) {
  note.textContent = text;
  note.className = isError ? 'field-note err' : 'field-note';
}

/**
 * SHP 묶음 하나를 고르는 칸(폴더 또는 파일들). 묶음이 여러 개면 드롭다운이 나온다(prefer에 맞는 것이 기본).
 * state = {bundle, error} — error가 있으면 [검사]가 그 문구를 띄운다.
 */
function shpPicker({ id, label, dir, need, prefer, onChange = () => {} }) {
  const input = fileInput(id, dir, dir ? null : '.shp,.shx,.dbf,.prj,.cpg');
  const select = el('select');
  select.id = `${id}-pick`;
  select.hidden = true;
  select.setAttribute('aria-label', `${label} 중 쓸 SHP`);
  const note = el('p', 'field-note');
  const state = { bundle: null, error: null, picked: false };
  let bundles = [];

  function pick() {
    const b = bundles[select.selectedIndex];
    state.bundle = b;
    const missing = need.filter((e) => !b.parts[e]);
    state.error = missing.length ? `${b.label}.shp 옆에 ${missing.map((e) => '.' + e).join(', ')} 파일이 있어야 합니다` : null;
    const others = Object.keys(b.parts).filter((e) => e !== 'shp').map((e) => '.' + e);
    setNote(note, state.error ?? `${b.label}.shp${others.length ? ' + ' + others.join(' ') : ''}`, !!state.error);
    onChange(state);
  }

  input.addEventListener('change', () => {
    bundles = shpBundles([...input.files]);
    state.picked = input.files.length > 0;
    select.replaceChildren(...bundles.map((b) => new Option(`${b.label}.shp`)));
    select.hidden = bundles.length < 2;
    if (bundles.length) {
      const preferred = prefer ? bundles.findIndex((b) => prefer.test(b.label)) : -1;
      select.selectedIndex = Math.max(0, preferred);
      return pick();
    }
    state.bundle = null;
    state.error = state.picked ? `${label}에 .shp 파일이 없습니다` : null;
    setNote(note, state.error ?? '', true);
    onChange(state);
  });
  select.addEventListener('change', pick);
  state.setError = (msg) => {
    state.error = msg;
    setNote(note, msg, true);
  };
  return { node: field(label, id, input, select, note), state, input };
}

const fmtM = (v) => (v == null ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: 1 }));

/**
 * 56차 연장 칸 고르기(바운더리 DBF를 읽은 뒤): 전체·RK4·골목길 칸(DBF 숫자 칸 + (없음)) + 단위(km·m) + 미리보기(앞 5행 m 값·합계·
 * RK4 + 골목길 ≠ 전체인 바운더리). totalOnly(메인도로) = 전체만. load(d, saved) = DBF(openDbf)와 저장된 고르기(len_map — 없으면 이름 짐작,
 * 단위는 전체 값 크기로 짐작). 고른 값은 mapping()·unit(), 저장할 모양은 value().
 */
function attrPicker(prefix, { totalOnly = false } = {}) {
  const keys = totalOnly ? ['total'] : ATTR_KEYS;
  const selects = Object.fromEntries(keys.map((k) => {
    const sel = el('select');
    sel.id = `${prefix}-${k}`;
    return [k, sel];
  }));
  const unit = el('select');
  unit.id = `${prefix}-unit`;
  unit.append(new Option('km', 'km'), new Option('m', 'm'));
  const grid = el('div', 'imp-attr-grid');
  for (const k of keys) {
    const lab = el('label', null, ATTR_LABEL[k]);
    lab.htmlFor = selects[k].id;
    grid.append(lab, selects[k]);
  }
  const ulab = el('label', null, '단위');
  ulab.htmlFor = unit.id;
  grid.append(ulab, unit);
  const preview = el('div', 'imp-attr-preview');
  preview.id = `${prefix}-preview`;
  const unitWarn = el('p', 'imp-line imp-warn'); // 리뷰 I1: 기억한 단위와 이번 값 크기가 다를 때
  unitWarn.id = `${prefix}-unit-warn`;
  unitWarn.hidden = true;
  const wrap = el('fieldset', 'field imp-attr');
  wrap.id = prefix;
  wrap.hidden = true;
  wrap.append(el('legend', null, totalOnly ? '연장 칸 — SHP 속성(메인도로는 전체 연장만)' : '연장 칸 — SHP 속성(계산 방법이 SHP 속성일 때 먼저 씀)'), grid, unitWarn, preview);
  let d = null;
  let idField = 'SRC_FILE';
  const mapping = () => Object.fromEntries(ATTR_KEYS.map((k) => [k, selects[k]?.value || null]));
  function render() {
    if (!d) return preview.replaceChildren();
    const m = mapping();
    if (!m.total) return preview.replaceChildren(el('p', 'field-note', '전체 연장 칸을 고르지 않았습니다 — 연장은 txt → 도형 순서로 구합니다'));
    const sum = attrSummary(readAttrRows(d, idField, m), unit.value);
    const cols = totalOnly ? ['total'] : ATTR_KEYS;
    const table = el('table', 'imp-attr-table');
    const head = el('tr');
    for (const t of ['ID', ...cols.map((k) => `${ATTR_LABEL[k]}(m)`)]) head.append(el('th', null, t));
    table.append(head);
    for (const r of sum.preview) {
      const tr = el('tr');
      tr.append(el('td', null, r.id || '(빈 칸)'), ...cols.map((k) => el('td', null, fmtM(r[k]))));
      table.append(tr);
    }
    const tot = cols.filter((k) => sum.totals[k] != null).map((k) => `${ATTR_LABEL[k]} ${km(sum.totals[k])} km`).join(' · ');
    const nodes = [table, el('p', 'imp-line', `합계(전체 값 있는 바운더리 ${sum.count}개): ${tot}`)];
    if (!totalOnly && sum.off.length) {
      const warn = el('div', 'imp-attr-off');
      warn.append(el('p', 'imp-line imp-warn', `RK4 + 골목길이 전체와 맞지 않는 바운더리 ${sum.off.length}개 — 값은 SHP 그대로 씁니다`));
      const ids = el('div', 'imp-ids');
      for (const r of sum.off.slice(0, 30)) ids.append(el('span', null, `${r.id}: 전체 ${fmtM(r.total)} · RK4 ${fmtM(r.rk4)} · 골목길 ${fmtM(r.alley)} m`));
      if (sum.off.length > 30) ids.append(el('span', null, `외 ${sum.off.length - 30}개`));
      warn.append(ids);
      nodes.push(warn);
    }
    preview.replaceChildren(...nodes);
  }
  for (const sel of [...Object.values(selects), unit]) sel.addEventListener('change', render);
  return {
    node: wrap,
    load(dbf, saved) {
      d = dbf;
      const names = numericFields(d.fields);
      const pre = prefillMapping(saved ?? null, names);
      for (const k of keys) {
        selects[k].replaceChildren(new Option('(없음)', ''), ...names.map((n) => new Option(n, n)));
        selects[k].value = pre[k] ?? '';
      }
      const totals = pre.total ? readAttrRows(d, idField, { total: pre.total }).map((r) => r.attr.total) : [];
      const pu = pickUnit(saved ?? null, Object.fromEntries(ATTR_KEYS.map((k) => [k, keys.includes(k) ? pre[k] ?? null : null])), totals);
      unit.value = pu.unit;
      unitWarn.textContent = pu.warn ?? '';
      unitWarn.hidden = !pu.warn;
      wrap.hidden = false;
      render();
    },
    clear() {
      d = null;
      wrap.hidden = true;
      unitWarn.hidden = true;
      preview.replaceChildren();
    },
    setId(v) {
      idField = v;
      render();
    },
    mapping,
    unit: () => unit.value,
    /** 저장할 고르기(len_map_set) — DBF를 읽었을 때만, 아니면 null */
    value: () => (d ? lenMapValue({ ...mapping(), unit: unit.value }) : null),
  };
}

// 63차: 링크 묶음 칸에서 지난번 고른 속성 — 파일 이름 모양(filePattern: RK1·RK2가 같은 칸)마다 이 브라우저에 기억(편의 — 없어도 이름 짐작).
const LG_MEMO = 'ksa.import.linkGroupFields';
function lgMemo() {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(LG_MEMO) ?? '{}') ?? {};
  } catch {
    return {};
  }
}
function lgRemember(stem, v) {
  try {
    globalThis.localStorage?.setItem(LG_MEMO, JSON.stringify({ ...lgMemo(), [filePattern(stem)]: v }));
  } catch {}
}
const LG_GUESS = /^(ROUTE|ROAD_?NAME|ROADNAME|NAME|ROAD_?NO|도로명?|노선)/i;
const baseName = (label) => label.slice(Math.max(label.lastIndexOf('/'), label.lastIndexOf('\\')) + 1);

/**
 * 63차 [링크 SHP로 나누기] — 링크 SHP 여러 개(.shp·.dbf·.prj·.cpg, 같은 이름끼리 묶음)를 한 번에. 파일마다: 태그(기본 파일 이름), 묶을 속성 열
 * (값 수·예시 값), 둘째 열(선택, 이어 붙임), 도로망과 맞출 ID 열(LINK_ID·LINKID·ID가 있으면 기본, (안 씀) = 레코드 번호 → 모양).
 * 등급 거르기는 기본 끔(파일이 메인도로를 정한다). state.files = [{label, stem, parts, d, error, tag(), f1(), f2(), id()}].
 */
function linkGroupPicker(id) {
  const input = fileInput(id, false, '.shp,.shx,.dbf,.prj,.cpg');
  const list = el('div', 'imp-lg-files');
  list.id = `${id}-files`;
  const note = el('p', 'field-note');
  const grade = el('input');
  grade.type = 'checkbox';
  grade.id = `${id}-grade`;
  const gradeLab = el('label', 'imp-check');
  gradeLab.append(grade, document.createTextNode(' 메인도로 등급(ROAD_K, 아래에서 고른 것)인 링크만 넣기'));
  const state = { files: [], picked: false, error: null };
  let seq = 0;
  input.addEventListener('change', async () => {
    const my = ++seq;
    state.picked = input.files.length > 0;
    state.error = null;
    const bundles = shpBundles([...input.files]);
    const rows = [];
    for (const [k, b] of bundles.entries()) {
      const stem = baseName(b.label);
      const f = { label: b.label, stem, parts: b.parts, d: null, error: null };
      if (!b.parts.dbf) f.error = `${b.label}.shp 옆에 .dbf 파일이 있어야 합니다`;
      else {
        try {
          f.d = openDbf(await b.parts.dbf.arrayBuffer(), b.parts.cpg ? await b.parts.cpg.text() : undefined);
        } catch {
          f.error = `${b.label}.dbf를 읽지 못했습니다`;
        }
      }
      rows.push(lgRow(f, k));
    }
    if (my !== seq) return;
    state.files = rows.map((r) => r.f);
    if (state.picked && !bundles.length) state.error = '링크 SHP(.shp)가 없습니다';
    else state.error = state.files.find((f) => f.error)?.error ?? null;
    list.replaceChildren(...rows.map((r) => r.node));
    setNote(note, state.error ?? (bundles.length ? `링크 파일 ${bundles.length}개 — 파일마다 묶을 속성을 고르세요` : ''), !!state.error);
    api.onRead?.();
  });

  function lgRow(f, k) {
    const box = el('fieldset', 'field imp-lg-file');
    box.append(el('legend', null, `${f.label}.shp`));
    if (f.error) {
      box.append(el('p', 'field-note err', f.error));
      return { f, node: box };
    }
    const stats = fieldStats(f.d);
    const memo = lgMemo()[filePattern(f.stem)] ?? {};
    const has = (n) => stats.some((s) => s.name === n);
    const mk = (sid, label, opts, value) => {
      const sel = el('select');
      sel.id = `${id}-${sid}-${k}`;
      sel.append(...opts);
      if (value != null) sel.value = value;
      const lab = el('label', null, label);
      lab.htmlFor = sel.id;
      return { sel, nodes: [lab, sel] };
    };
    const opt = (s) => new Option(`${s.name} — 값 ${s.distinct}개${s.empty ? ` · 빈칸 ${s.empty}` : ''}${s.samples.length ? ` · 예: ${s.samples.join(', ')}` : ''}`, s.name);
    const guess = has(memo.f1) ? memo.f1 : stats.find((s) => LG_GUESS.test(s.name))?.name ?? stats[0]?.name ?? '';
    const f1 = mk('field', '묶을 속성', stats.map(opt), guess);
    const f2 = mk('field2', '둘째 속성 (선택, 이어 붙임)', [new Option('(없음)', ''), ...stats.map(opt)], has(memo.f2) ? memo.f2 : '');
    const idGuess = memo.id !== undefined && (memo.id === '' || has(memo.id)) ? memo.id
      : stats.find((s) => ID_FIELDS.includes(s.name.toUpperCase()))?.name ?? '';
    const idSel = mk('id', '도로망과 맞출 ID 열', [new Option('(안 씀 — 레코드 번호, 안 되면 모양으로)', ''), ...stats.map((s) => new Option(s.name, s.name))], idGuess);
    const tag = el('input');
    tag.id = `${id}-tag-${k}`;
    tag.maxLength = 20;
    tag.autocomplete = 'off';
    tag.value = f.stem;
    const tagLab = el('label', null, '태그 (같은 값이 다른 파일에도 있으면 ID 끝에 붙음)');
    tagLab.htmlFor = tag.id;
    const grid = el('div', 'imp-attr-grid');
    grid.append(...f1.nodes, ...f2.nodes, ...idSel.nodes, tagLab, tag);
    box.append(grid, el('p', 'field-note', `링크 ${f.d.count.toLocaleString('en-US')}개`));
    Object.assign(f, { f1: () => f1.sel.value, f2: () => f2.sel.value || null, id: () => idSel.sel.value || null, tag: () => tag.value.trim().normalize('NFC') || f.stem,
      remember: () => lgRemember(f.stem, { f1: f1.sel.value, f2: f2.sel.value, id: idSel.sel.value }) });
    return { f, node: box };
  }

  const node = field('메인도로 링크 SHP (여러 개 고를 수 있음 — 예: RK1·RK2·RK3 따로)', id, input, note, list, gradeLab);
  node.hidden = true;
  const api = { node, state, input, grade: () => grade.checked, onRead: null };
  return api;
}

/** 63차: 링크 묶음 하나의 KSA txt — [Polygon] = 그 링크 점들의 볼록 껍질(파일에만, 저장 안 함), [SelectedLinkOffsets] = 링크 번호. */
export function linkGroupTxt(unit, links) {
  return writeKsaTxt(convexHull(linkPoints(links, unit.link_idx)), unit.link_idx);
}

/**
 * 63차: 링크 묶음 파일들(linkGroupPicker state.files) + 도시 링크(readLinkShp) + 도로망 DBF(ID 맞추기용, 없으면 null) → linkGroups 결과 +
 * 파일마다 맞춘 방법. ID 열을 골랐는데 도로망 DBF에 같은 이름 열이 없으면 그 파일은 레코드 번호 → 모양으로(how에 'no_net_id' 표시).
 */
export function readLinkGroupFiles(inputs, links, netDbf, grades) {
  const netNames = netDbf ? netDbf.fields.map((f) => f.name) : [];
  const files = inputs.map((x) => {
    const up = readLineShp(x.shp);
    if (up.n !== x.d.count) throw Object.assign(new Error('shp_dbf_mismatch'), { file: x.label });
    const lenF = x.d.field('LINK_LEN') ?? x.d.fields.find((f) => f.name.toUpperCase() === 'LINK_LEN');
    const upLen = lenF ? Float64Array.from({ length: up.n }, (_, i) => Math.round(x.d.num(i, lenF))) : null;
    let ids = null;
    let noNetId = false;
    if (x.idField) {
      const name = netNames.find((n) => n.toUpperCase() === x.idField.toUpperCase()); // 대소문자 무시(LINK_ID ↔ link_id)
      const nf = name && netDbf.field(name);
      if (nf) {
        const uf = x.d.field(x.idField);
        ids = { up: Array.from({ length: up.n }, (_, i) => cellText(x.d, i, uf)), net: Array.from({ length: netDbf.count }, (_, j) => cellText(netDbf, j, nf)) };
      } else noNetId = true;
    }
    const m = matchLinks(up, upLen, links, ids);
    const cover = coverMatch(up, links, m.map); // 100차: 못 맞춘 것은 위치로(KSA 판이 다른 파일도)
    return { label: x.label, tag: x.tag, how: m.how, noNetId, values: groupValues(x.d, x.f1, x.f2), map: m.map, cover, up };
  });
  const out = linkGroups(files, links, grades);
  out.files.forEach((st, i) => (st.noNetId = files[i].noNetId));
  return out;
}

/**
 * 56차 수정 1(I2): 이번 SHP의 속성 연장 행 중 이 도시에 이미 있는 ID(대소문자 무시) → 연장만 바꿀 목록.
 * rows = importPlan 행(메인은 bid가 'M-…'), existingLen = {지금 bid: length_m}. → [{bid(지금 이름), length_m, rk4_length_m, alley_length_m, from}]
 * 63차: 메인 링크 묶음 행(length_src 'links')도 — link_idx·link_box·link_count를 같이(같은 ID의 링크·연장만 바꿈, 진행 그대로).
 */
export function attrUpdates(rows, existingLen) {
  const byLower = new Map(Object.keys(existingLen).map((b) => [b.toLowerCase(), b]));
  return rows.filter((r) => (r.length_src === 'attr' || r.length_src === 'links') && byLower.has(r.bid.toLowerCase())).map((r) => {
    const bid = byLower.get(r.bid.toLowerCase());
    const out = { bid, length_m: r.length_m, rk4_length_m: r.rk4_length_m ?? null, alley_length_m: r.alley_length_m ?? null, from: existingLen[bid] ?? 0 };
    return r.length_src === 'links' ? { ...out, link_idx: r.link_idx, link_box: r.link_box ?? null, link_count: r.link_count } : out;
  });
}

/** 결과 한 줄: 기존 바운더리 N개 연장 전·후. */
export function attrUpdLine(n, before, after, links = false) {
  return `기존 바운더리 ${n}개: ${links ? '링크·연장을 새 링크 파일로' : '연장을 SHP 속성 값으로'} 바꿈 (전 ${km(before)} km → 후 ${km(after)} km)`;
}

const HOW_TEXT = { id: 'ID 열', record: '레코드 번호', geom: '모양(끝점 1 m · 길이 2 m)' };

/** 63차 검사 결과 줄: 파일마다 맞춘 방법·못 맞춘 링크(개수·km)·속성 없음·등급 밖, 값 → ID 표, 겹친 링크, 폴리곤 메인과 겹침. */
export function linkGroupLines({ files, mapping, dups, overlap }) {
  const out = [];
  for (const f of files) {
    const p = el('p', `imp-line${f.unmatched || f.no_value_links ? ' imp-warn' : ''}`);
    p.textContent = `${f.label}: 링크 ${f.total}개 · 맞춤 ${HOW_TEXT[f.how]}${f.noNetId ? '(도시 링크에 그 ID 열이 없어 대신)' : ''} ${f.matched}개`
      + (f.covered ? `(그중 ${f.covered}개는 위치로 — 다른 판 도로망에서 만든 링크)` : '')
      + (f.unmatched ? ` · 못 맞춘 링크 ${f.unmatched}개(${km(f.unmatched_m)} km, 뺌)` : '')
      + (f.no_value_links ? ` · 속성 없음 ${f.no_value_links}개 링크(건너뜀)` : '')
      + (f.off_grade ? ` · 등급 밖 ${f.off_grade}개(뺌)` : '');
    out.push(p);
  }
  if (dups.n) out.push(el('p', 'imp-line imp-warn', `두 묶음(파일)에 같이 있는 링크 ${dups.n}개(${km(dups.m)} km) — ID 순으로 앞 묶음에만 셉니다`));
  if (overlap) out.push(el('p', 'imp-line imp-warn', `폴리곤 메인도로 바운더리(메시 칸·SHP)와 같이 잡힌 링크 ${overlap}개 — 일일 계산은 ID 순으로 앞 바운더리에만 셉니다`));
  if (mapping.length) {
    const box = el('section', 'imp-problems imp-lg-map');
    box.id = 'imp-lg-map';
    box.append(el('h3', null, `속성 값 → 메인도로 ID ${mapping.length}개`));
    const ids = el('div', 'imp-ids');
    for (const m of mapping) ids.append(el('span', null, `${m.file} · ${m.value} → ${m.bid}`));
    box.append(ids);
    out.push(box);
  }
  return out;
}

/** .prj 내용(없으면 ''). */
const prjText = async (parts) => (parts?.prj ? (await parts.prj.text()) : '');

/** txt 폴더 칸: .txt만 모은다. 대소문자만 다른 같은 이름은 Drive에서 한 파일이 되므로 오류로 막는다. */
function txtPicker(id, label = '바운더리 txt 폴더 (선택)') {
  const input = fileInput(id, true);
  const note = el('p', 'field-note');
  const state = { files: [], error: null };
  input.addEventListener('change', () => {
    const all = [...input.files];
    state.files = all.filter((f) => extOf(f.name) === 'txt');
    const seen = new Map();
    const dups = new Set();
    for (const f of state.files) {
      const k = f.name.toLowerCase();
      if (seen.has(k)) dups.add(f.name);
      seen.set(k, f);
    }
    state.error = dups.size ? `같은 이름의 txt가 여러 개 있습니다: ${[...dups].join(', ')}` : null;
    const other = all.length - state.files.length;
    setNote(note, state.error ?? `txt ${state.files.length}개${other ? ` (txt 아닌 파일 ${other}개는 안 씀)` : ''}`, !!state.error);
  });
  return { node: field(label, id, input, note), state, input };
}

function readError(what, e) {
  return `${what}: ${READ_TEXT[e?.message] ?? '파일을 읽지 못했습니다'}`;
}

// 저장 단계의 boundaries_upsert 413은 파일 크기가 아니라 본문 크기 — 단계마다 문구가 다르다.
function apiError(e, stage) {
  if (stage === 'save' && e?.code === 'too_large') return '바운더리 도형이 너무 커서 저장하지 못했습니다. 관리자에게 알려 주세요';
  if (e?.message === 'upload_failed') return `파일 ${e.failed}개를 올리지 못했습니다. 파일 옆 [다시 시도] 또는 [이어서 하기]를 눌러 주세요`;
  if (e?.message === 'server_old_attr') return '서버를 먼저 배포해야 합니다 — 이 서버는 기존 바운더리 연장 바꾸기(SHP 속성)를 모릅니다. 아무것도 바꾸지 않았습니다';
  if (e?.message === 'server_old_ow') return '서버를 먼저 배포해야 합니다 — 이 서버는 "덮어쓰기"를 모릅니다. 아무것도 바꾸지 않았습니다';
  if (stage === 'overwrite' && e?.code === 'conflict') return '서버에 쌓아 둔 새 바운더리 묶음이 없어졌습니다(아직 아무것도 안 바뀜). [이어서 하기]를 누르면 처음부터 다시 보냅니다';
  if (stage === 'overwrite' && e?.code === 'bad_request') return '확인 글자가 도시 이름과 맞지 않아 덮어쓰지 않았습니다(아직 아무것도 안 바뀜). 닫고 다시 해 주세요';
  if (e?.message === 'server_old') return '서버를 먼저 배포해야 합니다 — 이 서버는 "새 바운더리만 추가"를 모릅니다. 아무것도 바꾸지 않았습니다';
  if (e?.message === 'city_exists') return '같은 이름의 도시가 이미 있습니다. 닫고 그 도시 탭에서 [바운더리 다시 가져오기]를 써 주세요';
  if (e?.code) {
    return apiErrorText(e, {
      forbidden: '관리자만 할 수 있습니다',
      not_found: '도시를 찾을 수 없습니다',
      too_large: '200MB가 넘는 파일이 있어 올릴 수 없습니다',
      bad_request: '서버가 받지 않는 값이 있습니다',
      network_incomplete: 'Drive에 KSA 도로망 파일 네 개가 다 있지 않습니다. [이어서 하기]를 누르면 다시 확인해 올립니다',
      network_mismatch: 'Drive의 KSA 도로망 파일이 방금 올린 것과 다릅니다. [이어서 하기]를 누르면 다시 확인해 올립니다',
      compute_running: '계산이 도는 중이라 지금은 덮어쓸 수 없습니다(아직 아무것도 안 바뀜). 계산이 끝난 뒤 [이어서 하기]를 눌러 주세요',
    });
  }
  // 12-17 점검: 코드 없는 오류를 다 '파일을 읽지 못했습니다'로 말했다 — 진짜 파일 읽기 오류만 그 문구, 나머지는 관리자에게도 알린다.
  if (e?.name === 'NotReadableError' || e?.name === 'NotFoundError') return '파일을 읽지 못했습니다. 파일이 그대로 있는지 확인해 주세요';
  reportError('도시 바운더리 가져오기', '알 수 없는 오류로 멈췄습니다', `stage=${stage ?? ''} ${errDetail(e)}`);
  return '알 수 없는 오류가 났습니다 — [이어서 하기]를 눌러도 같으면 관리자에게 알려 주세요';
}

/** link_files 목록 → 계산에 쓸 원본 링크 SHP·DBF 쌍(지도와 같은 pickLinkPair) + 그 판을 가리키는 key. 없으면 no_drive_links,
 * md5가 빠졌으면 drive_link_md5(받은 바이트를 맞춰 볼 수 없으면 계산에 안 쓴다 — 리뷰 M3). */
export function driveLinkPair(files) {
  const pair = pickLinkPair(files ?? []);
  if (!pair) throw new Error('no_drive_links');
  if (!pair.shp.md5 || !pair.dbf.md5) throw new Error('drive_link_md5');
  return { pair, key: [pair.shp.name, pair.shp.md5, pair.dbf.name, pair.dbf.md5].join('|') };
}

/** 25차: 다시 가져오기에서 링크 SHP를 안 골랐는데 연장 계산이 필요할 때 — Drive에 올린 그 도시 원본 링크 SHP·DBF를 받아 md5까지
 * 맞춰 본다. 경량 .ksl은 쓰지 않는다(21차: 계산은 원본만). memo = 대화상자에 남겨 둔 지난 받기 — link_files의 이름·md5가 같으면
 * 다시 안 받는다(리뷰 M1). → {shp, dbf, name, key, prj(.prj 글, 없으면 '')} */
export async function driveLinks(cityId, memo = {}) {
  const { files } = await call('link_files', { city_id: cityId }, { timeout: 60_000 });
  const { pair, key } = driveLinkPair(files);
  if (memo.got?.key === key) return memo.got;
  const bufs = [];
  for (const f of [pair.shp, pair.dbf]) {
    const buf = await callBytes('asset_get', { city_id: cityId, kind: 'link', name: f.name });
    if ((await md5Blob(new Blob([buf]))) !== f.md5) throw new Error('drive_link_md5');
    bufs.push(buf);
  }
  // 56차: 좌표계 확인용 .prj(같은 이름, 있으면) — 작은 글이라 md5 대조는 안 한다
  const stem = (n) => n.slice(0, n.lastIndexOf('.')).toLowerCase();
  const prjF = (files ?? []).find((f) => /\.prj$/i.test(f.name) && stem(f.name) === stem(pair.shp.name));
  const prj = prjF ? new TextDecoder().decode(await callBytes('asset_get', { city_id: cityId, kind: 'link', name: prjF.name })) : '';
  return (memo.got = { shp: bufs[0], dbf: bufs[1], name: pair.shp.name, key, prj });
}

/** 33차: import_files 한 종류 → 항목 줄 문구. have = {count, name, modified} | null. */
export function driveHaveText(kind, have) {
  if (!have) return '지금 Drive에 없음';
  const what = kind === 'network_ksa' ? `KSA 도로망 ${have.count}/4개` : have.name ?? `txt ${have.count}개`;
  const d = new Date(have.modified ?? NaN); // 97차: 리야드 날짜(Drive는 UTC로 준다)
  const day = Number.isNaN(d.getTime()) ? '' : `, ${riyadhToday(d)}`;
  return `지금 Drive에 있음 (${what}${day}) · 그대로 둠`;
}

// ---- 44차 [추가] / [덮어쓰기] ----
// 종류 key: alley(골목길 바운더리 SHP) · main(메인도로 바운더리 SHP) · link(링크 SHP). 덮어쓰기 = 그 종류만 지우고 새 파일로.
const OW_LOST_TEXT = '다른 덮어쓰기와 겹쳐 새 파일이 없어졌습니다(지금 데이터는 그대로입니다). [이어서 하기]를 누르면 파일부터 다시 올립니다';
const OW_PROBE = '00000000-0000-4000-8000-000000000000'; // 확인용(빈 rows) — 서버는 아무것도 안 쓴다
const OW_LABEL = { alley: '골목길 바운더리', main: '메인도로 바운더리', link: '링크 파일' };
const OW_SHORT = { alley: '골목길', main: '메인도로', link: '링크' };
// 리뷰 m2(사실 고침): 일일 계산(ci/compute.py)은 KSA 도로망 네 파일만 쓴다 — 링크 SHP는 지도·가져오기 연장 매칭용.
const OW_LINK_TEXT = '지도에 보이는 링크 SHP·경량 파일을 새 것으로 바꿉니다 — 일일 계산은 KSA 도로망 파일 기준이라 영향이 없습니다';
// Drive 파일 종류(uploadPlan kind) → 덮어쓰기 key. 이 파일들이 새 묶음(keep)이고 나머지 옛 파일은 휴지통으로.
const OW_FILE_KIND = { boundary: 'alley', boundary_txt: 'alley', boundary_main: 'main', boundary_main_txt: 'main', network: 'link' };
export const owKeyOfFile = (kind) => OW_FILE_KIND[kind] ?? null;
const PROGRESS = '진행 기록(상태·담당자·시작일·완료일·완료 연장·현장 완료·영상 조사)';

/** 모드 칸 밑 "지금 있는 것" 한 줄. n = 지금 바운더리 수(링크는 안 씀), have = import_files 결과(없으면 파일 줄 빼고). */
export function owNowText(key, n, have) {
  if (key === 'link') {
    const shp = have?.network?.shp ?? 0;
    return have ? (shp ? `지금 링크 파일 ${shp}묶음` : '지금 링크 파일 없음') : '';
  }
  const [bnd, txt] = key === 'alley' ? ['boundary', 'boundary_txt'] : ['boundary_main', 'boundary_main_txt'];
  const files = (have?.[bnd]?.count ?? 0) + (have?.[txt]?.count ?? 0);
  return `지금 ${OW_LABEL[key]} ${n}개${have ? ` · 파일 ${files}개` : ''}`;
}

/** 첫 번째 확인 글(줄 배열). kinds = [{key, n, txtOld}](n = 바운더리 수, 링크는 묶음 수, txtOld = txt를 안 골라 휴지통으로 갈 지금 txt 수). */
export function owConfirmLines(kinds) {
  const lines = [];
  for (const { key, n, txtOld = 0 } of kinds) {
    if (key === 'link') {
      lines.push(`링크 파일${n ? ` ${n}묶음` : ''}: ${OW_LINK_TEXT}.`);
      continue;
    }
    lines.push(`${OW_LABEL[key]} ${n}개와 ${PROGRESS}을 모두 지우고 새 파일 기준으로 처음부터 시작합니다.`);
    if (txtOld) lines.push(`${OW_SHORT[key]} txt를 고르지 않아 지금 txt ${txtOld}개도 휴지통으로 옮깁니다(현황 표의 [txt] 버튼이 사라짐).`);
  }
  if (kinds.some((k) => k.key !== 'link')) lines.push('일일 기록과 올린 조사 파일은 남습니다.');
  lines.push('Drive의 옛 파일은 휴지통으로 옮깁니다(30일 안에 Drive에서 되살릴 수 있음). 같은 이름 파일은 그 자리에서 새 내용으로 바뀝니다.');
  return lines;
}

/** 두 번째 확인: 친 글자가 도시 이름이나 '덮어쓰기'인가(서버 app_boundaries_overwrite와 같은 규칙, NFC). */
export const owConfirmOk = (typed, cityName) => [cityName, '덮어쓰기'].includes(typed.trim().normalize('NFC'));

/** 바운더리 결과 한 줄 — 종류마다 따로(리뷰 m3). ow = {alley|main: {result: {deleted, inserted, skipped}}},
 * other = 덮어쓰지 않은 종류의 저장 {key, n, addOnly} | null(그 종류 행이 없음). 덮어쓴 것이 없으면 null(예전 문구를 쓴다). */
export function owSummaryLine(ow, other) {
  const seg = ['alley', 'main'].filter((key) => ow[key]?.result).map((key) => {
    const r = ow[key].result;
    return `${OW_SHORT[key]}: 덮어씀 ${r.deleted}→${r.inserted}개${r.skipped ? `(다른 종류와 이름이 겹쳐 빠진 것 ${r.skipped}개)` : ''}`;
  });
  if (!seg.length) return null;
  if (other?.n) seg.push(`${OW_SHORT[other.key]}: ${other.n}개 ${other.addOnly ? '추가' : '저장'}`);
  return seg.join(' · ');
}

/** 링크·휴지통 결과 줄들. trash = [{key, trashed, failed, error, superseded}]. */
export function owResultLines(trash) {
  const lines = [];
  if (trash.some((t) => t.key === 'link')) lines.push('링크 파일을 새 것으로 바꿨습니다 — 지도와 다음 가져오기 연장 계산에 쓰입니다(일일 계산은 KSA 도로망 기준이라 영향 없음)');
  if (trash.length) lines.push(`드라이브 휴지통으로 옮긴 파일 ${trash.reduce((n, t) => n + (t.trashed ?? 0), 0)}개`);
  const sup = trash.filter((t) => t.superseded);
  if (sup.length) lines.push(`${sup.map((t) => OW_SHORT[t.key]).join('·')}: 그 뒤에 다른 덮어쓰기가 있어 옛 파일 정리는 그쪽 가져오기가 합니다(여기서는 안 옮김)`);
  return lines;
}

/** 휴지통으로 못 옮긴 것 — 없으면 null. 낡은 확정(superseded)은 실패가 아니다. */
export function owTrashFailText(trash) {
  const bad = trash.filter((t) => !t.superseded && (t.failed || t.error));
  if (!bad.length) return null;
  const n = bad.reduce((s, t) => s + (t.failed ?? 0), 0);
  return `Drive 휴지통으로 옮기지 못한 ${n ? `파일 ${n}개가` : `옛 파일(${bad.map((t) => OW_LABEL[t.key]).join('·')})이`} 있습니다 — 바운더리·링크는 이미 새 것으로 바뀌었습니다. [휴지통 다시 시도]를 누르거나, 다음에 덮어쓰기로 가져올 때 다시 옮깁니다`;
}

export function driveLinkError(e) {
  if (e?.message === 'no_drive_links') return 'Drive에 이 도시 링크 SHP가 없습니다 — 연장을 구하려면 링크 SHP 폴더도 골라 주세요';
  if (e?.message === 'drive_link_md5') return 'Drive의 링크 SHP를 확인하지 못했습니다(확인값 md5가 없거나 받은 내용과 다름) — 다시 검사하거나 링크 SHP 폴더를 골라 주세요';
  if (e?.code === 'too_large') return 'Drive의 링크 SHP가 너무 커서 받을 수 없습니다 — 링크 SHP 폴더를 골라 주세요';
  return `Drive의 링크 SHP를 받지 못했습니다 — ${apiError(e)}`;
}

/** 전체 구역 결과 한 줄(Task 26 B) — 메시 지역만 / 새 지역만(바운더리 기준) / 섞임. */
function regionText({ length_m, locals, missing, fallback }) {
  const y = km(length_m);
  const meshLocals = locals.filter((l) => !missing.includes(l)).join(' + ');
  if (fallback) return `전체 구역: 새 지역(${missing.join(', ')}) — 바운더리 기준 ${y} km`;
  if (!missing.length) return `전체 구역 ${y} km (${meshLocals})`;
  return `전체 구역 ${y} km (${meshLocals} + 새 지역 ${missing.join(', ')} 바운더리)`;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

/** 골목길 연장용 링크: ROAD_K가 grades 밖이면 roadK·len 둘 다 0으로 — matchLength·meshTotal은 roadK로 거른다.
 * (51차 보정 4: txt 연장은 이걸 안 쓰고 raw로 그 txt를 그대로 더한다 — 예전 R27 txt 등급 거르기는 사용자 결정으로 없앰.) */
export function withGrades(links, grades) {
  // 51차 보정 4: raw = 거르기 전 링크 — importPlan의 txt 연장은 그 txt를 그대로(등급 거르기 없이) 더한다
  return { ...links, roadK: links.roadK.map((k) => (grades.has(k) ? k : 0)), len: links.len.map((v, i) => (grades.has(links.roadK[i]) ? v : 0)), raw: links.raw ?? links };
}

/** 메인 칸을 실제로 만들 때만(메시를 고르고 id 열이 있어 칸이 1개 이상 나옴) 골목 등급에서 메인 등급을
 * 뺀다(R27 §3 — 메시가 없거나 칸을 못 만들면 메인 칸과 이중으로 셀 일이 없으니 골목 등급 = 조사 대상
 * 4~9 그대로 — 51차부터 LINK_K는 기준 아님). */
export function alleyGradeSet(mainResult, mainRoadK) {
  const hasMainCells = !!(mainResult && mainResult.units.length > 0);
  return kindFilter(hasMainCells ? mainRoadK : []).alley;
}

/** 사라지는 메인 칸 bid 목록. mainResult가 없으면(메시를 안 골랐음) 메인 칸은 그대로 두니 빈 배열. noId면
 * 메시 DBF에 id·mesh 열이 없어 칸을 하나도 못 알아낸 것일 뿐 — 기존 메인 칸이 진짜 사라진 게 아니니 역시
 * 빈 배열(지우기 목록에 전부 올라가는 걸 막는다, R27 §4). */
export function removedMainBids(existingMain, mainResult) {
  if (!mainResult || mainResult.noId) return [];
  if (mainResult.known) return existingMain.filter((b) => !mainResult.known.has(b)); // SHP: 문제로 빠진 ID는 사라진 게 아니다
  const newMain = new Set(mainResult.units.map((u) => u.bid));
  return existingMain.filter((b) => !newMain.has(b));
}

/** 다시 가져오기의 existing([{bid, kind}], 사라지는 것 계산용). 7차: 시트로 만든 도시(sheetOnly)는 폴리곤이 있던 것만 —
 * 시트에만 있고 폴리곤이 없던 bid는 SHP에 없어도 '사라진' 게 아니다. */
export function reimportExisting(boundaries, sheetOnly) {
  return boundaries.filter((b) => !sheetOnly || b.polygon?.length > 0 || Array.isArray(b.link_idx))
    .map((b) => ({ bid: b.bid, kind: b.kind, ...(Array.isArray(b.link_idx) ? { links: true } : {}) })); // 63차: 링크 묶음(폴리곤 없음)도 있던 것
}

// 메시 칸 bid 모양(mainroad.js meshMainUnits: 'M-' + 정수들을 '-'로 이음, 같은 id 중복이면 '_n'). SHP 메인(shpMainUnits)은
// bid = 'M-' + ID 열 값 그대로라 임의 문자(예: 'M-ZD_001')일 수 있어 안 겹친다(showResult의 leftMesh 경고도 같은 모양으로 본다).
const MESH_MAIN_ID_RE = /^M-\d+(-\d+)*(_\d+)?$/;

/** 8차: "메인도로 바운더리" 다시 가져오기 기본 선택 — 지금 메인 바운더리가 메시 칸 모양이면 'mesh', 임의 ID(SHP)면 'shp',
 * 없으면 'none'. 다시 가져오기가 기존 메인 바운더리를 모르고 열려 조용히 바뀌는 일이 없게 미리 맞춰 둔다. */
export function mainModeFromExisting(existingMain, linkMain = false) {
  if (linkMain) return 'links'; // 63차: 메인 링크 묶음이 있으면 [링크 SHP로 나누기]
  if (!existingMain.length) return 'none';
  return existingMain.every((b) => MESH_MAIN_ID_RE.test(b)) ? 'mesh' : 'shp';
}

/** 지금 도시(dash)의 [바운더리 다시 가져오기]·[바운더리·링크 넣기](sheet_only) — main.js 헤더와 [도시 설정]이 같이 쓴다. */
export function openReimport(dash, onDone) {
  openCityImport({
    existingLen: Object.fromEntries(dash.boundaries.map((b) => [b.bid, b.length_m ?? 0])), // 56차: 같은 ID 연장 바꿈 전 값
    city: dash.cities.find((c) => c.id === dash.city_id), existing: reimportExisting(dash.boundaries, !!dash.sheet_only),
    cities: dash.cities, mainRoadK: dash.main_road_k, sheetOnly: !!dash.sheet_only, onDone,
    allBids: dash.boundaries.map((b) => b.bid), sheetTotal: dash.total_m ?? null,
    existingPolys: dash.boundaries.filter((b) => (b.kind ?? 'alley') === 'alley' && b.polygon?.length).map((b) => b.polygon),
    existingMainPolys: dash.boundaries.filter((b) => b.kind === 'main' && b.polygon?.length).map((b) => b.polygon), // 63차 겹침 경고
  });
}

/**
 * 메인도로 바운더리 SHP(readPolygons 결과) → 메인 단위. 연장 = SHP 속성 전체(56차, attrUnit) → txt 오프셋 합 → 메인 등급(mainRoadK) 링크 매칭
 * (importPlan 그대로, 링크는 메인 등급만 남겨서 — 51차 리뷰 I1: 메인 txt도 메인 등급만, 골목 txt처럼 그대로가 아님). bid = 'M-' + ID(이미 M-면 그대로). 같은 ID·빈 ID·빈 도형은 문제로 뺀다.
 * known = 이번 SHP에 있던 bid 전부(문제로 빠진 것 포함) — 사라지는 메인 바운더리 계산용.
 */
export function shpMainUnits(polys, txts, links, mainRoadK, attrUnit = 'km') {
  const k = new Set(mainRoadK);
  const plan = importPlan({ shpRows: polys.rows, skipped: polys.skipped, txts, linkLengths: null, links: withGrades(links, k), existing: [], matchK: k, endpoints: true, attrUnit }); // 메인 = 끝점 규칙(47차 R2)
  const problems = plan.problems.map((p) => ({ ...p, id: p.id && mainBid(p.id) }));
  // M-를 붙인 뒤에 다시 본다: 'X'와 'M-X'는 importPlan엔 다른 ID지만 둘 다 'M-X'가 된다. 서버 bid 상한 60자도 여기서.
  const count = new Map();
  for (const r of plan.rows) count.set(mainBid(r.bid), (count.get(mainBid(r.bid)) ?? 0) + 1);
  for (const [bid, n] of count) if (n > 1) problems.push({ kind: 'dup_id', id: bid, detail: '' });
  for (const bid of count.keys()) if (bid.length > 60) problems.push({ kind: 'too_long', id: bid, detail: `${bid.length}자` });
  const bad = new Set(problems.map((p) => p.id));
  const units = plan.rows
    .map(({ bid, polygon, link_count, length_m, length_src }) => ({ bid: mainBid(bid), polygon, link_count, length_m, kind: 'main', length_src }))
    .filter((u) => !bad.has(u.bid));
  const known = new Set([...polys.rows, ...(polys.skipped ?? [])].map((r) => r.id).filter(Boolean).map(mainBid));
  return { units, crossing_m: 0, roadK: mainRoadK, problems, known, fromShp: true };
}

/**
 * 대화상자를 연다. city 없음 = 새 도시(이름 입력), city {id, name} = 그 도시 다시 가져오기.
 * ksaOnly(city 필수) = [도시 설정]의 KSA 도로망만 올리기 — 같은 고르기·문제 목록·올리기·network_ksa_finish, 바운더리는 안 건드림.
 * existing = 그 도시의 지금 바운더리 [{bid, kind}](사라지는 것 계산용, 종류별), cities = 이름 중복 확인용.
 * mainRoadK = 그 도시에 저장된 메인도로 ROAD_K(체크박스 기본값, 없으면 1·2·3).
 * sheetOnly(7차) = 시트로 만든 도시에 바운더리·링크 넣기 — [연장은 시트 값 그대로 두기](기본 켬): 켜면 서버가 기존 bid의
 * 연장을 그대로 두고 총 연장(출처 '시트')도 안 건드린다. 끄면 SHP 연장으로 덮고 총 연장은 보통 도시처럼(메시면 메시, 아니면 해제).
 * 25차: 보통 도시 다시 가져오기는 항목(바운더리 SHP·txt·링크 SHP·메시·메인도로·KSA 도로망)마다 따로 고른다 — 고른 항목만 바뀌고
 * 안 고른 항목은 Drive·DB 모두 그대로(33차: 시트 도시도 — 시트에 없던 새 bid만 체크 칸, 항목마다 "지금 Drive에 있음"). existingPolys = 지금 골목길 폴리곤들(바운더리 SHP 없이 메시만 고를 때 새 지역 구역).
 * onDone(cityId)는 대화상자를 닫을 때 도시가 정해져 있으면 부른다(새 탭·바뀐 값 다시 불러오기).
 */
export function openCityImport({ city = null, existing = [], cities = [], mainRoadK = null, ksaOnly = false, sheetOnly = false, allBids = [], sheetTotal = null, existingPolys = [], existingMainPolys = [], existingLen = {}, onDone = () => {} }) {
  const savedK = mainRoadK?.length ? mainRoadK : DEFAULT_ROAD_K;
  const existingAlley = existing.filter((b) => (b.kind ?? 'alley') === 'alley').map((b) => b.bid);
  const existingMain = existing.filter((b) => b.kind === 'main').map((b) => b.bid);
  // 8차: "메인도로 바운더리" 라디오 — 'none'(기본)|'mesh'|'shp'. 다시 가져오기는 지금 메인 바운더리 모양에 맞춰 미리 고른다.
  let mode = mainModeFromExisting(existingMain, existing.some((b) => b.kind === 'main' && b.links));
  // 24차: 보통 도시 다시 가져오기의 "가져오기 방식" — 새 바운더리만 추가(기본, 기존 것은 하나도 안 건드리고 지우지도 않음)|
  // 전체 다시 맞추기(예전 그대로 — 고치기·사라진 것 지우기). 시트 도시(7차)는 기존 bid에 폴리곤을 넣는 게 목적이라 고르기 없음.
  const wayChoice = !!city && !ksaOnly && !sheetOnly;
  // 25차: 항목마다 고르기(안 고른 항목은 그대로). 33차: 시트 도시 [바운더리·링크 넣기]도 — 이미 넣은 파일은 다시 안 골라도 된다.
  const itemChoice = !!city && !ksaOnly;
  // txt만 고를 때 맞춰 볼 지금 bid — 시트 도시는 existing이 폴리곤 있는 것뿐이라(reimportExisting) 전부(allBids)로. 종류는 서버처럼 'M-' 접두어.
  const txtAlley = allBids.filter((b) => !b.startsWith('M-'));
  const txtMain = allBids.filter((b) => b.startsWith('M-'));
  // 리뷰 M1: 시트 도시의 "시트에 있던 bid"는 서버(keep_sheet_length·upsert on conflict)처럼 정확히 같은 이름만 — 대소문자만 다르면
  // 서버엔 새 행이라 아래 caseOnly로 문제(case_mismatch)로 뺀다.
  const sheetExact = new Set(allBids);
  const hadLower = new Map(allBids.map((b) => [b.toLowerCase(), b]));
  const isNew = (bid) => !sheetExact.has(bid);
  const caseOnly = (bid) => !sheetExact.has(bid) && hadLower.has(bid.toLowerCase());
  let addOnly = wayChoice;
  const driveMemo = {}; // Drive 링크 원본 받은 것(리뷰 M1) — [다시 고르기]·[검사]를 되풀이해도 같은 판이면 다시 안 받는다
  // 56차: 이 도시에서 지난번 고른 연장 칸(len_map) — 없거나 옛 Edge면 이름 짐작. DBF를 읽을 때 기다린다(대화상자를 연 직후 고르는 경우).
  const savedLenMap = city && !ksaOnly ? call('len_map', { city_id: city.id }).catch(() => null) : Promise.resolve(null);
  const bndAttr = attrPicker('imp-attr');
  const mainAttr = attrPicker('imp-main-attr', { totalOnly: true });
  // 12-12: 골목길 바운더리 연장 계산 방법(3 보기) — 고른 것을 먼저, 그 값이 없는 바운더리만 나머지 순서로. 이 브라우저에 기억(편의).
  const SRC_MEMO = 'ksa.import.lengthSrc';
  const srcSelect = el('select');
  srcSelect.id = 'imp-length-src';
  srcSelect.append(
    new Option('바운더리 SHP 속성 값(SUM_LEN 등 고른 칸)', 'attr'),
    new Option('txt에 적힌 링크 연장 합', 'txt'),
    new Option('도로망 링크 ROAD_K 4~9, 길이 2/3 이상 안(바운더리끼리 중복 없이)', 'geom'),
  );
  try { srcSelect.value = localStorage.getItem(SRC_MEMO) || 'attr'; } catch { srcSelect.value = 'attr'; }
  if (!srcSelect.value) srcSelect.value = 'attr';
  srcSelect.addEventListener('change', () => { try { localStorage.setItem(SRC_MEMO, srcSelect.value); } catch { /* 저장 안 돼도 됨 */ } });
  const srcField = field('골목길 연장 계산 방법', 'imp-length-src', srcSelect,
    el('p', 'field-note', '고른 방법을 먼저 씁니다. 그 값이 없는 바운더리(속성 빈칸·txt 없음 등)만 나머지 방법(SHP 속성 → txt → 도로망) 순서로 채웁니다.'));
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'imp-title');
  const title = el('h2', null, ksaOnly ? `${city.name} KSA 도로망 올리기` : sheetOnly ? `${city.name} 바운더리·링크 넣기` : city ? `${city.name} 바운더리 다시 가져오기` : '도시 추가');
  title.id = 'imp-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  head.append(title, closeBtn);
  const body = el('div', 'dlg-body');
  dlg.append(head, body);

  let job = null;
  let busy = false;
  const setBusy = (v) => {
    busy = v;
    closeBtn.disabled = v;
  };
  dlg.addEventListener('cancel', (e) => busy && e.preventDefault()); // 저장 중 Esc로 닫히지 않게
  dlg.addEventListener('close', () => {
    dlg.remove();
    if (job?.cityId != null) onDone(job.cityId);
  });

  // ---- 1단계: 고르기 ----
  const form = el('div', 'dlg-step');
  const nameInput = el('input');
  nameInput.id = 'imp-name';
  nameInput.maxLength = 30;
  nameInput.autocomplete = 'off';
  const idSelect = el('select');
  idSelect.id = 'imp-id-field';
  const idNote = el('p', 'field-note');
  // 지역(local): 메시 DBF 값마다 체크박스(여러 개) + 새 이름 입력. 새 이름 = 메시에 칸이 없는 지역 → 바운더리가 그 구역.
  const localBox = el('div', 'imp-locals');
  localBox.id = 'imp-local';
  const newLocal = el('input');
  newLocal.id = 'imp-local-new';
  newLocal.maxLength = 30;
  newLocal.autocomplete = 'off';
  newLocal.setAttribute('aria-label', '새 지역 이름');
  const localNote = el('p', 'field-note');
  const newRow = el('div', 'imp-local-new');
  newRow.append(newLocal, button('+ 지역 추가', () => addLocal(), 'btn sm'));
  newLocal.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    addLocal();
  });
  const localField = el('fieldset', 'field');
  localField.append(el('legend', null, '전체 구역 지역 (local, 여러 개 고를 수 있음)'), localBox, newRow, localNote);
  localField.hidden = true;
  const chosenLocals = () => [...localBox.querySelectorAll('input:checked')].map((b) => b.value);

  // 메인도로 등급: 메시를 골랐을 때만. 고른 등급 = 메인 칸 연장, 골목 등급(4~9)의 나머지 = 골목길 연장.
  const roadKBox = el('div', 'imp-locals');
  roadKBox.id = 'imp-roadk';
  for (let k = 1; k <= 9; k++) {
    const box = el('input');
    box.type = 'checkbox';
    box.value = String(k);
    box.checked = savedK.includes(k);
    const lab = el('label', 'imp-check');
    lab.append(box, document.createTextNode(` ${k}`));
    roadKBox.append(lab);
  }
  const roadKField = el('fieldset', 'field');
  roadKField.append(el('legend', null, '메인도로 등급 ROAD_K (고른 등급 = 메인도로, 나머지 4~9 = 골목길)'), roadKBox);
  roadKField.hidden = true;
  let meshOk = false; // 메시 DBF를 읽어 지역 칸을 띄웠음
  // ROAD_K는 실제로 메인 단위를 만드는 경로가 고른 상태일 때만 보인다(mode='none'이면 메인 등급을 고를 이유가 없다).
  const syncRoadK = () => (roadKField.hidden = !((mode === 'mesh' && meshOk) || (mode === 'shp' && mainBnd.state.bundle) || (mode === 'links' && lg.state.files.length)));
  const chosenK = () => [...roadKBox.querySelectorAll('input:checked')].map((b) => Number(b.value));

  function localCheck(value, checked, isNew) {
    const box = el('input');
    box.type = 'checkbox';
    box.value = value;
    box.checked = checked;
    const lab = el('label', 'imp-check');
    lab.append(box, document.createTextNode(` ${value}${isNew ? ' (새 지역)' : ''}`));
    localBox.append(lab);
  }

  function addLocal() {
    const name = newLocal.value.trim().normalize('NFC'); // 서버 localsArg와 같은 모양
    if (!name || name.length > 30) return setNote(localNote, '지역 이름은 1~30자로 넣어 주세요', true);
    const have = [...localBox.querySelectorAll('input')].map((b) => b.value.toLowerCase());
    if (have.includes(name.toLowerCase())) return setNote(localNote, '이미 있는 지역입니다', true);
    localCheck(name, true, true);
    newLocal.value = '';
    setNote(localNote, '', false);
  }

  let bndSeq = 0;
  let meshSeq = 0;
  const bnd = shpPicker({
    id: 'imp-bnd', label: '바운더리 폴더', dir: true, need: ['shp', 'shx', 'dbf'],
    onChange: async (s) => {
      const seq = ++bndSeq; // 다른 SHP를 그사이 고르면 늦게 끝난 앞 읽기 결과는 버린다
      idSelect.replaceChildren();
      setNote(idNote, '', false);
      bndAttr.clear();
      if (!s.bundle?.parts.dbf) return;
      try {
        const cpg = s.bundle.parts.cpg ? await s.bundle.parts.cpg.text() : undefined;
        const d = openDbf(await s.bundle.parts.dbf.arrayBuffer(), cpg);
        const names = d.fields.map((f) => f.name);
        const saved = (await savedLenMap)?.alley;
        if (seq !== bndSeq) return;
        idSelect.replaceChildren(...names.map((n) => new Option(n, n, false, n === 'SRC_FILE')));
        if (!names.length) setNote(idNote, 'DBF에 열이 없습니다', true);
        bndAttr.setId(idSelect.value);
        bndAttr.load(d, saved);
      } catch {
        if (seq === bndSeq) setNote(idNote, readError('바운더리 DBF', null), true);
      }
    },
  });
  const txt = txtPicker('imp-txt');
  const link = shpPicker({ id: 'imp-link', label: '링크 SHP 폴더', dir: true, need: ['shp', 'shx', 'dbf'], prefer: /link/i });
  const mesh = shpPicker({
    id: 'imp-mesh', label: '전체 구역 3x3 메시 SHP (선택)', dir: false, need: ['shp', 'dbf'],
    onChange: async (s) => {
      const seq = ++meshSeq;
      localBox.replaceChildren();
      setNote(localNote, '', false);
      localField.hidden = true;
      meshOk = false;
      syncMainSection();
      if (!s.bundle || s.error) return;
      try {
        const cpg = s.bundle.parts.cpg ? await s.bundle.parts.cpg.text() : undefined;
        const d = openDbf(await s.bundle.parts.dbf.arrayBuffer(), cpg);
        if (seq !== meshSeq) return;
        const f = d.field('local');
        if (!f) return s.setError(`${s.bundle.label}.dbf에 local 열이 없습니다 (지역을 나누는 열)`);
        const values = new Set();
        for (let i = 0; i < d.count; i++) if (!d.deleted(i)) values.add(String(d.value(i, f)).trim().normalize('NFC'));
        const want = (city?.name ?? nameInput.value).trim().toLowerCase();
        for (const v of [...values].filter(Boolean).sort()) localCheck(v, v.toLowerCase() === want, false);
        localField.hidden = false;
        meshOk = true;
        syncMainSection();
      } catch {
        if (seq === meshSeq) s.setError(`${s.bundle.label}.dbf를 읽지 못했습니다 (DBF가 깨졌거나 다른 형식)`);
      }
    },
  });

  // 메인도로 바운더리 SHP(선택) — 있으면 메인 단위 = 이 폴리곤(메시 칸 대신). ID 열은 골목길처럼 고른다(기본 SRC_FILE).
  const mainIdSelect = el('select');
  mainIdSelect.id = 'imp-main-id-field';
  const mainIdNote = el('p', 'field-note');
  const mainIdField = field('메인도로 바운더리 ID 열', 'imp-main-id-field', mainIdSelect, mainIdNote);
  mainIdField.hidden = true;
  let mainSeq = 0;
  const mainBnd = shpPicker({
    id: 'imp-main', label: '메인도로 바운더리 폴더 (선택)', dir: true, need: ['shp', 'shx', 'dbf'],
    onChange: async (s) => {
      const seq = ++mainSeq;
      mainIdSelect.replaceChildren();
      setNote(mainIdNote, '', false);
      mainAttr.clear();
      syncMainSection();
      if (!s.bundle?.parts.dbf) return;
      try {
        const cpg = s.bundle.parts.cpg ? await s.bundle.parts.cpg.text() : undefined;
        const d = openDbf(await s.bundle.parts.dbf.arrayBuffer(), cpg);
        const names = d.fields.map((f) => f.name);
        const saved = (await savedLenMap)?.main;
        if (seq !== mainSeq) return;
        mainIdSelect.replaceChildren(...names.map((n) => new Option(n, n, false, n === 'SRC_FILE')));
        if (!names.length) setNote(mainIdNote, 'DBF에 열이 없습니다', true);
        mainAttr.setId(mainIdSelect.value);
        mainAttr.load(d, saved);
      } catch {
        if (seq === mainSeq) setNote(mainIdNote, readError('메인도로 바운더리 DBF', null), true);
      }
    },
  });
  const mainTxt = txtPicker('imp-main-txt', '메인도로 바운더리 txt 폴더 (선택)');
  const lg = linkGroupPicker('imp-lg'); // 63차 [링크 SHP로 나누기]
  lg.onRead = () => syncRoadK();
  idSelect.addEventListener('change', () => bndAttr.setId(idSelect.value));
  mainIdSelect.addEventListener('change', () => mainAttr.setId(mainIdSelect.value));

  // "메인도로 바운더리": 없음(기본)·메시 칸으로 만들기·SHP 넣기 — 전체 구역용 메시를 고르는 것과 메인 단위(M-…)를
  // 만드는 것을 분리한다(2026-11-05: 메시만 골랐는데 메인 칸이 조용히 생기던 문제). SHP 입력칸은 그 옵션일 때만 보인다.
  const MODE_LABEL = { none: '없음', mesh: '3x3 메시 칸으로 만들기', shp: '메인도로 바운더리 SHP 넣기', links: '링크 SHP로 나누기 (속성별 링크 묶음)' };
  const modeBox = el('div', 'imp-locals');
  modeBox.id = 'imp-main-mode';
  for (const [v, label] of Object.entries(MODE_LABEL)) {
    const box = el('input');
    box.type = 'radio';
    box.id = `imp-main-mode-${v}`;
    box.name = 'imp-main-mode';
    box.value = v;
    box.checked = mode === v;
    box.addEventListener('change', () => {
      mode = v;
      // 63차: [덮어쓰기]는 메인 SHP 칸·링크 묶음 칸이 같은 'main' — 방식을 바꾸면 [추가]로 되돌린다(안 보이는 칸의 선택이 남지 않게)
      ow.main = false;
      for (const r of document.querySelectorAll('input[name="imp-ow-main"][value="add"], input[name="imp-ow-mainlinks"][value="add"]')) r.checked = true;
      for (const sync of owSyncs) sync();
      syncMainSection();
    });
    const lab = el('label', 'imp-check');
    lab.append(box, document.createTextNode(` ${label}`));
    modeBox.append(lab);
  }
  const modeField = el('fieldset', 'field');
  modeField.append(el('legend', null, '메인도로 바운더리'), modeBox);

  const WAY_NOTE = {
    add: '이미 있는 바운더리는 모양·상태·조사자·날짜·비고·진행을 그대로 두고, SHP에 새로 생긴 것만 넣습니다. 지우는 것도 없습니다. '
      + '단, 연장 칸(SHP 속성)을 고르면 같은 ID 바운더리의 연장은 그 값으로 바꿉니다(진행은 그대로). '
      + 'txt는 바운더리 SHP와 같이 고르면 새로 넣는 바운더리 것만, txt만 고르면 지금 바운더리 것 중 Drive에 없는 것만 올립니다.',
    all: 'SHP 기준으로 기존 바운더리의 모양·연장을 고치고, SHP에서 사라진 것은 지울지 고를 수 있습니다(상태·조사자·날짜·비고는 그대로).',
  };
  const wayNote = el('p', 'field-note', WAY_NOTE[addOnly ? 'add' : 'all']);
  const wayBox = el('div', 'imp-locals');
  wayBox.id = 'imp-way';
  for (const [v, label] of [['add', '새 바운더리만 추가 (기존 그대로)'], ['all', '전체 다시 맞추기']]) {
    const box = el('input');
    box.type = 'radio';
    box.id = `imp-way-${v}`;
    box.name = 'imp-way';
    box.value = v;
    box.checked = (v === 'add') === addOnly;
    box.addEventListener('change', () => {
      addOnly = v === 'add';
      wayNote.textContent = WAY_NOTE[v];
      syncWayK();
    });
    const lab = el('label', 'imp-check');
    lab.append(box, document.createTextNode(` ${label}`));
    wayBox.append(lab);
  }
  const wayField = el('fieldset', 'field');
  wayField.append(el('legend', null, '가져오기 방식'), wayBox, wayNote);
  // 리뷰 (a): ROAD_K는 계산이 기존 바운더리 전부의 골목/메인 링크를 나누는 데 쓴다 — "기존 그대로"에선 저장값으로 잠그고 저장도 안 한다.
  function syncWayK() {
    for (const box of roadKBox.querySelectorAll('input')) {
      if (addOnly) box.checked = savedK.includes(Number(box.value));
      box.disabled = addOnly;
    }
  }
  syncWayK();

  function syncMainSection() {
    const shpMode = mode === 'shp';
    lg.node.hidden = mode !== 'links';
    mainBnd.node.hidden = !shpMode;
    mainTxt.node.hidden = !shpMode;
    mainIdField.hidden = !shpMode || !mainBnd.state.bundle;
    if (!shpMode || !mainBnd.state.bundle) mainAttr.node.hidden = true;
    else if (mainAttr.value()) mainAttr.node.hidden = false;
    syncRoadK();
  }
  syncMainSection();

  const ksa = ksaPicker('imp-ksa');
  const keepBox = el('input');
  keepBox.type = 'checkbox';
  keepBox.id = 'imp-keep-sheet';
  keepBox.checked = true;
  const keepLab = el('label', 'imp-check');
  keepLab.append(keepBox, document.createTextNode(' 연장은 시트 값 그대로 두기'));
  const keepField = el('div', 'field');
  keepField.append(keepLab, el('p', 'field-note', '켜 두면 시트에 있던 바운더리는 연장·총 연장이 그대로이고 폴리곤만 들어갑니다. 끄면 SHP로 구한 연장으로 덮습니다.'));
  const keepSheet = () => sheetOnly && keepBox.checked;

  // 25차: 다시 가져오기는 항목마다 상태 한 줄 — 안 고른 항목은 지금 것(Drive·바운더리) 그대로. [빼기] = 고른 것을 되돌림.
  const itemNote = el('p', 'field-note imp-item-note', '바꿀 항목만 고르세요. 고르지 않은 항목은 Drive 파일도, 바운더리도 지금 그대로 둡니다.');
  function itemState(p) {
    const st = el('span', 'imp-item-state');
    p.driveText = null; // 33차: 지금 Drive에 있는 것(import_files) — 안 고른 항목 줄에
    const clear = button('빼기', () => {
      p.input.value = '';
      p.input.dispatchEvent(new Event('change'));
    }, 'btn sm');
    clear.setAttribute('aria-label', `${p.node.querySelector('label').textContent} 빼기`);
    const sync = () => {
      const on = p.input.files.length > 0;
      st.textContent = on ? '새 파일 고름' : p.driveText ?? '안 고름 · 지금 것 그대로 둠';
      st.classList.toggle('on', on);
      clear.hidden = !on;
    };
    p.input.addEventListener('change', sync);
    p.syncItem = sync;
    sync();
    const row = el('div', 'imp-item');
    row.append(st, clear);
    p.node.querySelector('label').after(row);
  }
  // 44차: [추가] / [덮어쓰기] — 다시 가져오기에서 골목길·메인도로 바운더리 SHP나 링크 SHP를 고르면 그 칸 밑에 나온다.
  // 기본 [추가] = 예전 그대로(위 "가져오기 방식"도 그대로 따른다). [덮어쓰기] = 그 종류만 지우고 새 파일로(두 번 확인, startJob 전).
  const ow = { alley: false, main: false, link: false };
  let have = null; // import_files 결과 — "지금 파일 N개", 링크 묶음 수
  const owN = { alley: () => txtAlley.length, main: () => txtMain.length, link: () => have?.network?.shp ?? 0 };
  const owOn = (key) => ow[key] && (key === 'alley' ? !!bnd.state.bundle : key === 'main' ? (mode === 'shp' && !!mainBnd.state.bundle) || (mode === 'links' && lg.state.files.length > 0) : !!link.state.bundle);
  const owSyncs = [];
  function owChoice(p, key, idKey = key) {
    const box = el('div', 'imp-locals imp-ow');
    box.id = `imp-ow-${idKey}`;
    const now = el('p', 'field-note imp-ow-now');
    const note = el('p', 'field-note');
    const wrap = el('fieldset', 'field imp-ow-field');
    const sync = () => {
      wrap.hidden = !p.input.files.length;
      now.textContent = owNowText(key, owN[key](), have);
      note.textContent = !ow[key] ? (key === 'link' ? '지금 것은 그대로 두고 새 파일을 더합니다' : '지금 것은 진행 그대로 두고 새 파일을 더합니다 — 연장 칸(SHP 속성)을 고르면 같은 ID 바운더리의 연장만 그 값으로 바꿉니다')
        : key === 'link' ? '옛 링크 파일을 Drive 휴지통으로 옮기고 새 파일만 남깁니다'
          : `지금 ${OW_LABEL[key]}와 진행 기록을 모두 지우고 새 파일로 처음부터 시작합니다 — 가져오기 전에 두 번 확인합니다`;
      note.className = ow[key] ? 'field-note err' : 'field-note';
      if (key === 'alley') syncKeep();
    };
    for (const [v, label] of [['add', '추가'], ['over', '덮어쓰기']]) {
      const r = el('input');
      r.type = 'radio';
      r.id = `imp-ow-${idKey}-${v}`;
      r.name = `imp-ow-${idKey}`;
      r.value = v;
      r.checked = v === 'add';
      r.addEventListener('change', () => {
        ow[key] = v === 'over';
        sync();
      });
      const lab = el('label', 'imp-check');
      lab.append(r, document.createTextNode(` ${label}`));
      box.append(lab);
    }
    wrap.append(el('legend', null, `${OW_LABEL[key]} 넣는 방식`), box, now, note);
    p.input.addEventListener('change', sync);
    owSyncs.push(sync);
    sync();
    p.node.append(wrap);
  }
  // 시트 도시에서 골목길을 덮어쓰면 시트 bid가 다 지워지니 "연장은 시트 값 그대로"는 쓸 수 없다 — 끄고 잠근다(풀면 원래대로).
  let keepWas = null;
  function syncKeep() {
    if (!sheetOnly) return;
    const lock = ow.alley && bnd.input.files.length > 0;
    if (lock && keepWas === null) [keepWas, keepBox.checked] = [keepBox.checked, false];
    if (!lock && keepWas !== null) [keepBox.checked, keepWas] = [keepWas, null];
    keepBox.disabled = lock;
  }

  if (itemChoice) {
    for (const p of [bnd, txt, link, mesh, mainBnd, mainTxt, lg, ksa]) itemState(p);
    for (const [p, key] of [[bnd, 'alley'], [mainBnd, 'main'], [link, 'link']]) owChoice(p, key);
    owChoice(lg, 'main', 'mainlinks'); // 63차: 링크 묶음도 메인도로 [추가]/[덮어쓰기]
    // 33차: 항목마다 지금 Drive에 있는 것(이름, 날짜) — 다시 안 골라도 된다는 걸 보이게. 메시는 Drive에 안 올려 그대로.
    // 옛 Edge(400)·끊김이면 그냥 "안 고름 · 지금 것 그대로 둠"(읽기만이라 아무것도 안 바뀜).
    call('import_files', { city_id: city.id }).then((r) => {
      have = r ?? null;
      for (const [p, kind] of [[bnd, 'boundary'], [txt, 'boundary_txt'], [link, 'network'], [mainBnd, 'boundary_main'], [mainTxt, 'boundary_main_txt'], [ksa, 'network_ksa']]) {
        p.driveText = driveHaveText(kind, r?.[kind]);
        p.syncItem();
      }
      for (const s of owSyncs) s();
    }, () => {});
  }

  const formMsg = el('p', 'dlg-msg');
  formMsg.setAttribute('role', 'alert');
  const checkBtn = button('검사', () => check(), 'btn primary');
  const formActions = el('div', 'dlg-actions');
  formActions.append(checkBtn);
  if (ksaOnly) form.append(ksa.node, formMsg, formActions);
  else if (!city) form.append(field('도시 이름', 'imp-name', nameInput));
  if (!ksaOnly) form.append(
    ...(wayChoice ? [wayField] : []), ...(itemChoice ? [itemNote] : []), bnd.node, txt.node, link.node, mesh.node, localField,
    field('바운더리 ID 열', 'imp-id-field', idSelect, idNote), srcField, bndAttr.node,
    modeField, mainBnd.node, mainTxt.node, mainIdField, mainAttr.node, lg.node, roadKField, ksa.node, ...(sheetOnly ? [keepField] : []), formMsg, formActions,
  );

  function formError() {
    if (ksaOnly) return ksa.state.picked ? null : 'KSA 도로망 폴더를 골라 주세요';
    if (!city) {
      const nameErr = cityNameError(nameInput.value.trim().normalize('NFC'), cities); // 서버 cityNameArg와 같은 NFC로 비교
      if (nameErr) return nameErr;
    }
    // 25차: 다시 가져오기는 바운더리 SHP·링크 SHP도 "선택" — 하나라도 고르면 된다. 새 도시·시트 도시는 예전처럼 둘 다 필수.
    if (itemChoice && !bnd.state.picked && !txt.state.files.length && !link.state.picked && !mesh.state.picked && !ksa.state.picked
      && !(mode === 'shp' && (mainBnd.state.picked || mainTxt.state.files.length)) && !(mode === 'links' && lg.state.picked)) return '바꿀 항목을 하나 이상 골라 주세요';
    const needBnd = !itemChoice || bnd.state.picked;
    if (needBnd && !bnd.state.bundle) return bnd.state.error ?? '바운더리 폴더를 골라 주세요 (SHP 필수)';
    if (bnd.state.error) return bnd.state.error;
    if (txt.state.error) return txt.state.error;
    if ((!itemChoice || link.state.picked) && !link.state.bundle) return link.state.error ?? '링크 SHP 폴더를 골라 주세요 (.shp, .shx, .dbf)';
    if (link.state.error) return link.state.error;
    if (mesh.state.error) return mesh.state.error;
    if (mesh.state.bundle && !chosenLocals().length) return '전체 구역의 지역(local)을 하나 이상 골라 주세요';
    if (needBnd && !idSelect.value) return '바운더리 ID 열을 골라 주세요';
    // mainBnd·mesh 둘 다 "선택"이다 — 다시 가져오기는 기존 메인 모양에 맞춰 mode를 미리 골라 두지만(위
    // mainModeFromExisting), 그렇다고 이번에 그 파일을 꼭 다시 올려야 하는 건 아니다(골목길만 고치는 재가져오기를
    // 막으면 안 된다). 파일을 안 주면 메인 단위는 그냥 안 바뀐다(check()가 mainResult를 null로 둠).
    if (mode === 'shp') {
      if (mainBnd.state.error) return mainBnd.state.error;
      if (mainTxt.state.error) return mainTxt.state.error;
      if (mainBnd.state.bundle && !mainIdSelect.value) return '메인도로 바운더리 ID 열을 골라 주세요';
    }
    if (mode === 'links') {
      if (lg.state.error) return lg.state.error;
      if (lg.state.files.some((f) => !f.f1())) return '링크 파일마다 묶을 속성을 골라 주세요';
    }
    if (((mode === 'mesh' && mesh.state.bundle) || (mode === 'shp' && mainBnd.state.bundle) || (mode === 'links' && lg.state.files.length)) && !chosenK().length) {
      return '메인도로 등급(ROAD_K)을 하나 이상 골라 주세요';
    }
    return null;
  }

  async function check() {
    const err = formError();
    formMsg.textContent = err ?? '';
    if (err) return;
    if (ksaOnly) return showResult({ rows: [], problems: [], removed: [], no_txt: 0 }, null, null); // 읽을 SHP 없음 — 도로망 문제만
    checkBtn.disabled = true;
    const progress = (t) => (formMsg.textContent = t) && tick();
    try {
      // 56차 보정 1: 좌표계는 EPSG:4326(WGS84)만 — 다르면 멈추고, .prj가 없으면 4326으로 보고 결과에 한 줄
      const prjWarn = [];
      // 리뷰 M5: .prj가 없으면 SHP 머리 bbox가 경위도 범위인지 본다(투영 좌표면 같은 문구로 멈춤)
      const prjBad = async (what, text, head) => {
        const kind = prjKind(text);
        if (kind === 'missing' && !shpLonLatOk(await head())) return `${what}: ${PRJ_BAD_TEXT}`;
        if (kind === 'missing') prjWarn.push(prjMissingText(what));
        return kind === 'bad' ? `${what}: ${PRJ_BAD_TEXT}` : null;
      };
      const lgChecks = mode === 'links' ? lg.state.files.map((f) => [`메인도로 링크 SHP(${f.label})`, f]) : []; // 63차: 파일마다 4326
      for (const [what, b] of [['바운더리 SHP', bnd.state.bundle], ['링크 SHP', link.state.bundle], ['메인도로 바운더리 SHP', mode === 'shp' ? mainBnd.state.bundle : null], ['메시 SHP', mesh.state.bundle], ...lgChecks]) {
        const bad = b ? await prjBad(what, await prjText(b.parts), () => b.parts.shp.slice(0, 100).arrayBuffer()) : null;
        if (bad) return (formMsg.textContent = bad);
      }
      let polys = null; // 25차: 다시 가져오기에서 바운더리 SHP를 안 골랐으면 null — 바운더리는 그대로
      if (bnd.state.bundle) {
        const b = bnd.state.bundle.parts;
        await progress('바운더리 SHP 읽는 중');
        try {
          polys = readPolygons(await b.shp.arrayBuffer(), await b.dbf.arrayBuffer(), idSelect.value, { cpg: b.cpg ? await b.cpg.text() : undefined, attrFields: bndAttr.mapping() });
        } catch (e) {
          return (formMsg.textContent = readError('바운더리 SHP', e));
        }
      }

      const txts = new Map();
      const tf = polys ? txt.state.files : []; // SHP 없이 txt만 고르면 읽지 않고 올리기만(연장은 다시 안 구함)
      for (let i = 0; i < tf.length; i++) {
        if (i % 20 === 0) await progress(`txt 읽는 중 ${i}/${tf.length}`);
        txts.set(stemOf(tf[i].name), await readTxt(tf[i]));
      }

      // 링크는 연장을 새로 구할 때만(바운더리·메시·메인도로 SHP) 필요하다. 링크 SHP를 안 골랐으면 Drive의 원본 SHP·DBF를
      // 받아 쓴다(25차 — 경량 .ksl은 지도 전용, 계산은 원본만: 21차).
      // 새 바운더리만 추가인데 SHP에 새 bid가 하나도 없으면 연장을 구할 일이 없다 — 받지 않는다(리뷰 M1).
      const had = new Set(allBids.map((b) => b.toLowerCase()));
      const polysNeed = !!polys && (!addOnly || owOn('alley') || polys.rows.some((r) => r.id && !had.has(r.id.toLowerCase())));
      const lgOn = mode === 'links' && lg.state.files.length > 0;
      const needLinks = polysNeed || !!mesh.state.bundle || (mode === 'shp' && !!mainBnd.state.bundle) || lgOn;
      let links = null;
      let netDbfBuf = null; // 63차: 링크 묶음 ID 맞추기용 도시 링크 DBF
      let driveLink = null;
      let noDriveLinks = false;
      if (link.state.bundle) {
        await progress('링크 SHP 읽는 중');
        const l = link.state.bundle.parts;
        try {
          netDbfBuf = await l.dbf.arrayBuffer();
          links = readLinkShp(await l.shp.arrayBuffer(), netDbfBuf);
        } catch (e) {
          return (formMsg.textContent = e?.message === 'no_field' ? '링크 DBF에 LINK_LEN, ROAD_K, LINK_K 열이 있어야 합니다' : readError('링크 SHP', e));
        }
      } else if (needLinks) {
        await progress('Drive의 링크 SHP 받는 중');
        let got;
        try {
          got = await driveLinks(city.id, driveMemo);
        } catch (e) {
          // 33차: 시트 도시에 링크가 아예 없으면 연장 매칭을 건너뛴다 — 시트 연장 그대로(바운더리 SHP만 쓸 때, 메시·메인 SHP는 링크 필수).
          if (e?.message === 'no_drive_links' && keepSheet() && !mesh.state.bundle && !(mode === 'shp' && mainBnd.state.bundle) && !lgOn) got = null;
          else return (formMsg.textContent = driveLinkError(e) + (sheetOnly && e?.message === 'no_drive_links' ? ' (또는 [연장은 시트 값 그대로 두기]를 켜기)' : ''));
        }
        if (got) {
          try {
            links = readLinkShp(got.shp, got.dbf);
            netDbfBuf = got.dbf;
          } catch (e) {
            return (formMsg.textContent = readError(`Drive의 링크 SHP(${got.name})`, e));
          }
          driveLink = got.name;
          const bad = await prjBad(`Drive의 링크 SHP(${got.name})`, got.prj, async () => got.shp.slice(0, 100));
          if (bad) return (formMsg.textContent = bad);
        } else noDriveLinks = true;
      }
      // 47차 리뷰 I5: 모양 점이 LINK_LEN과 안 맞는 링크가 1 %를 넘으면 도로망이 이상한 것 — 엔진(매일 계산)과 같은 기준으로 멈춘다
      const shapeMsg = links && shapeStop(links);
      if (shapeMsg) return (formMsg.textContent = shapeMsg);

      // 8차: "메인도로 바운더리"가 '없음'이면 메시·메인 SHP를 골랐어도 메인 단위는 안 만든다(메시는 전체 구역
      // 합계에만). 등급 체크박스 기본값(저장된 값, 없으면 1·2·3)은 그 경우 그냥 둔다(아무 데도 안 쓰임).
      const mainActive = mode !== 'none' && (mesh.state.bundle || mainBnd.state.bundle || lgOn);
      const mainK = mainActive ? chosenK() : savedK;
      let meshResult = null;
      let mainResult = null;
      let meshFiles = null; // {shp, dbf, cpg, locals} — 메인 칸 계산 뒤 전체 구역 연장 계산에 다시 쓴다
      if (mode === 'shp' && mainBnd.state.bundle) {
        await progress('메인도로 바운더리 읽는 중');
        const mb = mainBnd.state.bundle.parts;
        let mainPolys;
        try {
          mainPolys = readPolygons(await mb.shp.arrayBuffer(), await mb.dbf.arrayBuffer(), mainIdSelect.value, { cpg: mb.cpg ? await mb.cpg.text() : undefined, attrFields: mainAttr.mapping() });
        } catch (e) {
          return (formMsg.textContent = readError('메인도로 바운더리 SHP', e));
        }
        const mainTxts = new Map();
        for (const f of mainTxt.state.files) mainTxts.set(stemOf(f.name), await readTxt(f));
        mainResult = shpMainUnits(mainPolys, mainTxts, links, mainK, mainAttr.unit());
      }
      if (lgOn) { // 63차: 링크 SHP 속성별 메인 링크 묶음(폴리곤 없음)
        if (!links) return (formMsg.textContent = '링크 묶음은 이 도시 링크 SHP가 있어야 합니다 — 링크 SHP 폴더를 골라 주세요');
        await progress('메인도로 링크 묶음 계산 중');
        try {
          const inputs = [];
          for (const f of lg.state.files) {
            inputs.push({ label: `${f.label}.shp`, tag: f.tag(), shp: await f.parts.shp.arrayBuffer(), d: f.d, f1: f.f1(), f2: f.f2(), idField: f.id() });
          }
          const g = readLinkGroupFiles(inputs, links, netDbfBuf ? openDbf(netDbfBuf) : null, lg.grade() ? new Set(mainK) : null);
          for (const f of lg.state.files) f.remember();
          // A4: 폴리곤 메인 바운더리(메시 칸·SHP)와 같은 링크를 잡으면 알린다(엔진은 bid 순 앞 것 하나만 센다)
          const ok = gradeMask(links, new Set(mainK));
          const inPoly = new Uint8Array(ok.length);
          for (const rings of existingMainPolys) endFlags(rings, links, ok).forEach((v, i) => v === 3 && (inPoly[i] = 1));
          const txtFiles = g.units.map((u) => new File([linkGroupTxt(u, links)], `${u.bid}.txt`, { type: 'text/plain' }));
          mainResult = { units: g.units, crossing_m: 0, roadK: mainK, problems: g.problems, known: new Set(g.mapping.map((m) => m.bid)), fromLinks: true,
            lg: { files: g.files, mapping: g.mapping, dups: g.dups, overlap: owOn('main') ? 0 : overlapCount(g.units, inPoly) }, txtFiles };
        } catch (e) {
          return (formMsg.textContent = readError(`메인도로 링크 SHP${e?.file ? `(${e.file})` : ''}`, e));
        }
      }
      if (mesh.state.bundle) {
        await progress(mode === 'mesh' ? '메인도로 칸 계산 중' : '전체 구역 메시 읽는 중');
        const m = mesh.state.bundle.parts;
        try {
          const locals = chosenLocals();
          const [shp, dbf, cpg] = [await m.shp.arrayBuffer(), await m.dbf.arrayBuffer(), m.cpg ? await m.cpg.text() : undefined];
          meshFiles = { shp, dbf, cpg, locals };
          if (mode === 'mesh') { // '없음'·'SHP 넣기'면 메시는 전체 구역 연장에만 — 메인 칸은 안 만든다
            try {
              mainResult = { ...meshMainUnits(shp, dbf, locals, links, mainK, cpg), roadK: mainK };
            } catch (e) {
              if (e?.message !== 'no_mesh_id') throw e;
              mainResult = { units: [], crossing_m: 0, roadK: mainK, noId: true }; // 메인 칸 없이 골목길만
            }
          }
        } catch (e) {
          return (formMsg.textContent = readError('메시 SHP', e));
        }
      }

      // R27 §3: 메인 칸이 실제로 나왔을 때만 골목 등급에서 메인 등급을 뺀다.
      const alleyLinks = links && withGrades(links, alleyGradeSet(mainResult, mainK));

      if (meshFiles) {
        await progress('전체 구역 연장 계산 중');
        try {
          const bpolys = polys ? polys.rows.map((r) => r.rings) : existingPolys; // 새 지역(메시에 칸 없음)의 구역 = 이번(없으면 지금) 바운더리
          meshResult = { ...meshTotal(meshFiles.shp, meshFiles.dbf, meshFiles.locals, alleyLinks, meshFiles.cpg, bpolys), locals: meshFiles.locals };
        } catch (e) {
          return (formMsg.textContent = readError('메시 SHP', e));
        }
      }

      await progress(polys && alleyLinks ? '검사 중 — 골목길 연장 계산(링크 길이 2/3 규칙)' : '검사 중');
      let plan = polys
        ? importPlan({ shpRows: polys.rows, skipped: polys.skipped, txts, linkLengths: null, links: alleyLinks, existing: owOn('alley') ? [] : existingAlley, attrUnit: bndAttr.unit(), lengthSrc: srcSelect.value })
        : { rows: [], problems: [], removed: [], no_txt: 0, kept: 0 };
      // 시트 연장을 그대로 두면 시트에 있던 bid는 연장을 못 구해도 문제가 아니다(서버가 시트 값을 쓴다) — 폴리곤만 넣는다.
      if (keepSheet()) plan.problems = plan.problems.filter((p) => p.kind !== 'no_length' || isNew(p.id));
      if (sheetOnly) { // 리뷰 M1: 시트 bid와 대소문자만 다른 ID는 안 넣고 문제로(연장 0인 새 행이 조용히 생기지 않게)
        const mism = (rows) => rows.filter((r) => caseOnly(r.bid)).map((r) => ({ kind: 'case_mismatch', id: r.bid, detail: `시트: ${hadLower.get(r.bid.toLowerCase())}` }));
        if (!owOn('alley')) plan.problems = [...plan.problems, ...mism(plan.rows)]; // 44차 덮어쓰기면 시트 bid는 다 지워진다
        if (mainResult && !owOn('main')) mainResult = { ...mainResult, units: mainResult.units.filter((u) => !caseOnly(u.bid)), problems: [...(mainResult.problems ?? []), ...mism(mainResult.units)] };
      }
      // SHP 없이 txt만 고른 항목: 지금 도시에 없는 bid의 txt는 안 올리고 문제로 알린다.
      const orphans = itemChoice
        ? uploadPlan({ txts: polys ? [] : txt.state.files, mainTxts: mode === 'shp' && !mainBnd.state.bundle ? mainTxt.state.files : [], alleyBids: txtAlley, mainBids: txtMain })
          .txtUnknown.map((id) => ({ kind: 'txt_unknown', id, detail: '' }))
        : [];
      // 56차 수정 1(I2): [추가]에서 같은 ID 기존 바운더리 = 연장만 SHP 속성으로(덮어쓰기는 새로 시작이라 해당 없음, 시트 연장 유지도 아님)
      const attrUpd = keepSheet() ? [] : [
        ...(polys && !owOn('alley') ? attrUpdates(plan.rows.filter((r) => !plan.problems.some((p) => p.id === r.bid)), existingLen) : []),
        ...((mainResult?.fromShp || mainResult?.fromLinks) && !owOn('main') ? attrUpdates(mainResult.units, existingLen) : []),
      ];
      if (mainResult?.fromLinks) { // 63차: 같은 ID 기존 묶음(링크·연장만 바꿈)도 txt는 새로 쓴다
        const had = new Set(Object.keys(existingLen).map((b) => b.toLowerCase()));
        mainResult.updBids = mainResult.units.filter((u) => had.has(u.bid.toLowerCase())).map((u) => u.bid);
      }
      if (addOnly) { // 44차: 덮어쓰는 종류는 거르지 않는다(새 파일이 전부)
        if (!owOn('alley')) {
          plan = addOnlyPlan(plan, allBids);
          plan.no_txt = plan.rows.filter((r) => !txts.has(r.bid)).length; // 새로 넣는 것만 센다
        }
        if (mainResult && !owOn('main')) {
          const m = addOnlyPlan({ rows: mainResult.units, problems: mainResult.problems ?? [], removed: [] }, allBids);
          mainResult = { ...mainResult, units: m.rows, problems: m.problems, kept: m.kept };
        }
      }
      formMsg.textContent = '';
      // 56차: 이번에 쓴 칸 고르기 — 가져오기가 끝나면 도시에 기억(다음 가져오기 기본값)
      const lenMaps = [...(polys ? [{ kind: 'alley', map: bndAttr.value() }] : []), ...(mainResult?.fromShp ? [{ kind: 'main', map: mainAttr.value() }] : [])].filter((x) => x.map);
      showResult(plan, meshResult, mainResult, { polys: !!polys, driveLink, noDriveLinks, orphans, shapeBad: links?.shapeBad ?? 0, prjWarn, lenMaps, attrUpd });
    } catch (e) {
      formMsg.textContent = apiError(e);
    } finally {
      checkBtn.disabled = false;
    }
  }

  // 올릴 파일(25차 uploadPlan) — rows = 이번에 저장하는 행(골목 + kind 'main'). 바운더리 SHP를 안 골랐으면 txt는 지금 bid와 맞춰 본다.
  const bundleOf = (b) => (b ? Object.values(b.parts) : null);
  // 44차 owSet: 덮어쓰는 종류의 파일은 create_only 없이(같은 이름이 Drive에 있으면 새 내용으로).
  const filesFor = (rows, mainResult, owSet = {}) => uploadPlan({
    addOnly,
    onlySaved: addOnly || sheetOnly, // 33차: 시트 도시도 체크 뺀 새 bid의 txt는 안 올린다
    bnd: ksaOnly ? null : bundleOf(bnd.state.bundle),
    txts: ksaOnly ? [] : txt.state.files,
    link: ksaOnly ? null : bundleOf(link.state.bundle),
    ksa: ksa.state.files,
    // 63차: 링크 묶음은 올린 링크 SHP들을 메인도로 바운더리 폴더에(원본 보관 + 덮어쓰기 확정의 새 .shp), txt는 묶음마다 만든 것(껍질 + 오프셋)
    mainBnd: mainResult?.fromShp ? bundleOf(mainBnd.state.bundle) : mainResult?.fromLinks ? lg.state.files.flatMap((f) => Object.values(f.parts)) : null,
    mainTxts: mainResult?.fromLinks ? mainResult.txtFiles : mode === 'shp' && (mainResult?.fromShp || itemChoice) ? mainTxt.state.files : [],
    saveBids: !ksaOnly && bnd.state.bundle ? new Set(rows.filter((r) => r.kind !== 'main').map((r) => r.bid)) : null,
    saveMain: mainResult?.fromShp || mainResult?.fromLinks ? new Set([...rows.filter((r) => r.kind === 'main').map((r) => r.bid), ...(mainResult.updBids ?? [])]) : null,
    alleyBids: txtAlley,
    mainBids: txtMain,
  }).files.map((f) => (owSet[owKeyOfFile(f.kind)] || (mainResult?.fromLinks && f.kind === 'boundary_main_txt') ? { ...f, createOnly: false } : f)); // 63차: 만든 txt는 늘 새 것

  // 25차 새 바운더리만 추가(33차: 시트 도시는 시트에 없던 새 bid만 — 시트 bid는 늘 폴리곤을 넣는다): 새 bid마다 체크(기본 전부) + 모두 선택/해제 + "n개 중 k개 추가". 체크 뺀 것은 안 넣고 txt도 안 올린다.
  function pickBox(id, label, list, onChange) {
    const checks = list.map((r) => {
      const c = el('input');
      c.type = 'checkbox';
      c.value = r.bid;
      c.checked = true;
      return c;
    });
    if (!list.length) return { checks, node: null };
    const count = el('span', 'imp-pick-count');
    const sync = () => {
      count.textContent = `${list.length}개 중 ${checks.filter((c) => c.checked).length}개 추가`;
      onChange();
    };
    const setAll = (v) => {
      for (const c of checks) c.checked = v;
      sync();
    };
    const head = el('div', 'imp-pick-head');
    head.append(el('h3', null, label), count, button('모두 선택', () => setAll(true), 'btn sm'), button('모두 해제', () => setAll(false), 'btn sm'));
    const ids = el('div', 'imp-pick-ids');
    list.forEach((r, i) => {
      const lab = el('label', 'imp-check');
      lab.append(checks[i], document.createTextNode(` ${r.bid}`));
      ids.append(lab);
      checks[i].addEventListener('change', sync);
    });
    const node = el('section', 'imp-problems imp-pick');
    node.id = id;
    node.append(head, ids);
    count.textContent = `${list.length}개 중 ${list.length}개 추가`;
    return { checks, node };
  }

  // ---- 2단계: 검사 결과 ----
  function showResult(plan, meshResult, mainResult, { polys = true, driveLink = null, noDriveLinks = false, orphans = [], shapeBad = 0, prjWarn = [], lenMaps = [], attrUpd = [] } = {}) {
    // 서버는 새 행의 kind를 'M-' 접두어로 검사한다 — 골목 ID가 M-로 시작하면 그 묶음 전체가 400이 나기 전에 뺀다.
    const prefixed = plan.rows.filter((r) => r.bid.startsWith('M-')).map((r) => ({ kind: 'main_prefix', id: r.bid, detail: '' }));
    const bad = new Set([...plan.problems, ...prefixed].map((p) => p.id));
    const good = plan.rows
      .filter((r) => !bad.has(r.bid)) // 문제 있는 ID는 행이 있어도(dup_id 첫 행, bad_txt 대체 연장 등) 뺀다
      .map(({ bid, polygon, link_count, length_m, rk4_length_m = null, alley_length_m = null, length_src = null }) => ({ bid, polygon, link_count, length_m, rk4_length_m, alley_length_m, length_src })); // 서버로 보내는 모양 그대로
    // 51차: 메인 = RK4 0. 56차: 골목 null, 출처는 메인 SHP면 그대로(메시 칸은 도형)
    const mainUnits = (mainResult?.units ?? []).map((u) => ({ ...u, rk4_length_m: 0, alley_length_m: null, length_src: u.length_src ?? 'geom' }));
    // 도시 id는 아직 없을 수 있어(새 도시) 가장 긴 숫자로 잡고 크기를 센다 — 실제 본문은 이보다 작거나 같다.
    const { parts, tooBig } = splitByBytes([...good, ...mainUnits], (rows) => ({ city_id: Number.MAX_SAFE_INTEGER, rows, action: 'boundaries_upsert', keep_sheet_length: false }), { maxItems: ROWS_PER_CALL, maxItemBytes: MAX_ROW_BYTES });
    const ksaProblems = ksa.state.picked
      ? [...ksa.state.missing.map((id) => ({ kind: 'ksa_missing', id, detail: '' })), ...ksa.state.dups.map((id) => ({ kind: 'ksa_dup', id, detail: '' }))]
      : [];
    const problems = [...plan.problems, ...prefixed, ...(mainResult?.problems ?? []), ...tooBig.map((r) => ({ kind: 'too_big', id: r.bid, detail: `${Math.ceil(jsonBytes(r) / 1000)} KB` })), ...ksaProblems, ...orphans];
    const rows = parts.flat();
    const alleyRows = rows.filter((r) => r.kind !== 'main');
    const mainRows = rows.filter((r) => r.kind === 'main');
    const total = (list) => list.reduce((s, r) => s + r.length_m, 0);
    const sum = total(alleyRows);
    const k = problems.length;
    const step = el('div', 'dlg-step');
    // 44차: 검사 때 고른 덮어쓰기(이 결과로 가져올 때 그대로 쓴다 — 다시 고르면 [검사]부터 다시)
    const owNow = { alley: owOn('alley'), main: owOn('main'), link: owOn('link') };

    const keptText = (n, key) => (owNow[key] ? ` · 덮어쓰기 — 지금 ${owN[key]()}개와 진행 기록은 지움` : addOnly ? ` · 이미 있는 것 ${n ?? 0}개 (그대로 둠)` : '');
    const newText = (key) => (addOnly && !owNow[key] ? '새로 추가 ' : '');
    // 요약 개수·km는 체크한 것만 센다(리뷰 M2) — syncGo가 체크를 바꿀 때마다 다시 쓴다.
    const alleySum = el('p', 'imp-summary');
    const sheetNew = el('p', 'imp-line imp-warn');
    const mainSum = el('p', 'imp-summary');
    const syncSummary = (chosen) => {
      const a = chosen.filter((r) => r.kind !== 'main');
      const m = chosen.filter((r) => r.kind === 'main');
      alleySum.textContent = `골목길 ${newText('alley')}${a.length}개 · ${km(total(a))} km${keptText(plan.kept, 'alley')}`;
      if (mainResult) mainSum.textContent = `${mainResult.fromLinks ? '메인도로 링크 묶음' : mainResult.fromShp ? '메인도로 바운더리' : '메인도로 칸'} ${newText('main')}${m.length}개 · ${km(total(m))} km${keptText(mainResult.kept, 'main')}`;
      const added = chosen.filter((r) => isNew(r.bid) && !owNow[r.kind === 'main' ? 'main' : 'alley']).length;
      sheetNew.textContent = added ? `시트에 없던 새 바운더리 ${added}개가 추가됩니다(진행예정)` : '';
      sheetNew.hidden = !added;
    };
    syncSummary(rows);
    if (!ksaOnly && polys) step.append(alleySum);
    if (!ksaOnly && shapeBad) step.append(el('p', 'imp-line imp-warn', `모양 점이 LINK 길이와 맞지 않아 끝점 규칙으로 판정한 링크 ${shapeBad}개`));
    if (!ksaOnly && !polys) {
      step.append(el('p', 'imp-summary', '골목길 바운더리는 그대로 둡니다'));
      const txtN = filesFor([], mainResult).filter((f) => f.kind === 'boundary_txt').length;
      if (txt.state.files.length) step.append(el('p', 'imp-line', `txt ${txtN}개 올림${addOnly ? ' — Drive에 이미 있는 txt는 그대로 둠' : ''} (연장은 다시 안 구함)`));
    }
    if (itemChoice && link.state.bundle) step.append(el('p', 'imp-line', '링크 SHP를 새 파일로 바꿉니다(지도용 경량 파일도 다시 만듦)'));
    if (owNow.link) step.append(el('p', 'imp-line imp-warn', `덮어쓰기 — 옛 링크 파일은 Drive 휴지통으로 옮깁니다. ${OW_LINK_TEXT}`));
    if (driveLink) step.append(el('p', 'imp-line', `연장 계산은 Drive에 있는 링크 SHP(${driveLink}) 그대로 씀`));
    if (noDriveLinks) step.append(el('p', 'imp-line imp-warn', 'Drive에 이 도시 링크 SHP가 없어 연장 매칭은 건너뜁니다 — 시트 연장 그대로(새 바운더리는 SHP 속성 연장)'));
    if (keepSheet() && polys) {
      step.append(el('p', 'imp-line', '시트에 있던 바운더리는 연장을 시트 값 그대로 둡니다(위 합계는 SHP 기준)'));
      step.append(el('p', 'imp-line', sheetTotal != null ? `총 연장은 시트 값 유지 (${km(sheetTotal)} km)` : '총 연장은 시트 값 유지'));
    }
    // 끝난 도시에 시트에 없던 bid가 들어오면 진행예정으로 합계가 바뀐다 — 미리 알린다(7차 리뷰). 33차: 체크한 것만 센다(syncSummary).
    if (sheetOnly) step.append(sheetNew); // 리뷰 M3: 메시·메인 SHP만 골라 새 메인 칸이 생겨도
    if (mainResult) {
      step.append(mainSum);
      step.append(el('p', 'imp-line', `메인도로 등급 ROAD_K ${mainResult.roadK.join('·')}`));
      if (mainResult.crossing_m > 0) step.append(el('p', 'imp-line', `칸 경계에 걸친 메인도로 ${distLabel(mainResult.crossing_m)}(어느 칸에도 안 셈)`));
      if (mainResult.noId) step.append(el('p', 'imp-line', '메시 DBF에 id·mesh 열이 없어 메인도로 칸을 만들지 않습니다'));
      if (mainResult.lg) step.append(...linkGroupLines(mainResult.lg));
      if (meshResult?.missing.length && !mainResult.fromShp && !mainResult.fromLinks) step.append(el('p', 'imp-line', `새 지역(${meshResult.missing.join(', ')})은 메시 칸이 없어 메인도로 칸이 없습니다`));
    }
    for (const w of prjWarn) step.append(el('p', 'imp-line imp-warn', w));
    const updLine = attrUpd.length ? attrUpdLine(attrUpd.length, attrUpd.reduce((n, r) => n + r.from, 0), attrUpd.reduce((n, r) => n + r.length_m, 0), attrUpd.some((r) => r.link_idx)) : null;
    if (updLine) {
      const p = el('p', 'imp-summary');
      p.id = 'imp-attr-upd';
      p.textContent = updLine + (addOnly ? ' — 모양·진행은 그대로' : '');
      step.append(p);
    }
    // 56차: 연장 출처별 개수(1순위 SHP 속성 → txt → 도형)
    const bySrc = (src) => good.filter((r) => r.length_src === src).length;
    if (polys && good.length) step.append(el('p', 'imp-line', `연장 출처: SHP 속성 ${bySrc('attr')}개 · txt ${bySrc('txt')}개 · 도형 ${bySrc('geom')}개`));
    if (plan.no_txt > 0 && bySrc('attr') < good.length) step.append(el('p', 'imp-line', `txt 없음 ${plan.no_txt}개 — 링크 매칭 사용`));
    if (plan.attr_off?.length) {
      const box = el('section', 'imp-problems imp-attr-off');
      box.id = 'imp-attr-off';
      box.append(el('h3', null, `SHP 속성 RK4 + 골목길 ≠ 전체 ${plan.attr_off.length}개 (값은 그대로 씀)`));
      const ids = el('div', 'imp-ids');
      for (const r of plan.attr_off) ids.append(el('span', null, `${r.id}: 전체 ${fmtM(r.total)} · RK4 ${fmtM(r.rk4)} · 골목길 ${fmtM(r.alley)} m`));
      box.append(ids);
      step.append(box);
    }
    if (meshResult) step.append(el('p', 'imp-line', `골목길 합 ${km(sum)} km · ${regionText(meshResult)}`));

    if (k) {
      const box = el('section', 'imp-problems');
      box.append(el('h3', null, `문제 ${k}개`));
      for (const kind of Object.keys(PROBLEM_TEXT)) {
        const list = problems.filter((p) => p.kind === kind);
        if (!list.length) continue;
        const group = el('div', 'imp-group');
        group.append(el('div', 'imp-kind', `${PROBLEM_TEXT[kind]} ${list.length}개`));
        const ids = el('div', 'imp-ids');
        for (const p of list) ids.append(el('span', null, (p.id || '(빈 칸)') + (p.detail ? ` (${p.detail})` : '')));
        group.append(ids);
        box.append(group);
      }
      step.append(box);
    }

    // 사라지는 것은 종류별 — 메인 칸은 메시를 골라 실제로 다시 계산했을 때만.
    const removedMain = addOnly || owNow.main ? [] : removedMainBids(existingMain, mainResult);
    const removeBox = (id, label, list) => {
      const check = el('input');
      check.type = 'checkbox';
      check.id = id;
      if (!list.length) return { check, list };
      const box = el('section', 'imp-problems');
      box.append(el('h3', null, `${label} ${list.length}개`));
      const ids = el('div', 'imp-ids');
      for (const b of list) ids.append(el('span', null, b));
      const lab = el('label', 'imp-check');
      lab.append(check, document.createTextNode(` 이 ${list.length}개를 지웁니다 (체크 안 하면 그대로 둠)`));
      box.append(ids, lab);
      step.append(box);
      return { check, list };
    };
    // 메시 칸 → 메인도로 바운더리 SHP로 바꿀 때 지우기를 안 고르면 둘 다 남아 메인 표·KPI가 이중으로 센다 — 미리 알린다.
    const leftMesh = mainResult?.fromShp || mainResult?.fromLinks ? removedMain.filter((b) => MESH_MAIN_ID_RE.test(b)).length : 0;
    if (leftMesh) step.append(el('p', 'imp-line imp-warn', `기존 메시 칸 ${leftMesh}개가 남습니다(지우려면 아래에서 체크)`));
    const removes = [removeBox('imp-remove', '사라지는 바운더리', plan.removed), removeBox('imp-remove-main', mainResult?.fromShp || mainResult?.fromLinks ? '사라지는 메인도로 바운더리' : '사라지는 메인도로 칸', removedMain)];
    const deleteBids = () => removes.flatMap((r) => (r.check.checked ? r.list : []));
    // 44차: 덮어쓰는 종류는 고르기 없음 — 새 파일이 통째로 새 묶음
    const pickable = (list, key) => (owNow[key] ? [] : addOnly ? list : sheetOnly ? list.filter((r) => isNew(r.bid)) : []);
    const picks = [
      pickBox('imp-pick-alley', '추가할 골목길 바운더리', pickable(alleyRows, 'alley'), () => syncGo()),
      pickBox('imp-pick-main', mainResult?.fromLinks ? '추가할 메인도로 링크 묶음' : mainResult?.fromShp ? '추가할 메인도로 바운더리' : '추가할 메인도로 칸', pickable(mainRows, 'main'), () => syncGo()),
    ];
    for (const p of picks) if (p.node) step.append(p.node);
    const chosenRows = () => {
      const off = new Set(picks.flatMap((p) => p.checks.filter((c) => !c.checked).map((c) => c.value)));
      return rows.filter((r) => !off.has(r.bid));
    };

    const actions = el('div', 'dlg-actions');
    const go = button(ksaOnly ? 'KSA 도로망 올리기' : k ? `문제 ${k}개는 빼고 가져오기` : '문제 없는 것만 가져오기', async () => {
      const confirm = await confirmOverwrite(owNow); // 44차: 덮어쓰기면 확인 두 번(바운더리)·한 번(링크), 취소 = 아무것도 안 바뀜
      if (confirm !== null) startJob(chosenRows(), deleteBids(), meshResult, mainResult, owNow, confirm, lenMaps, { list: addOnly ? attrUpd : [], line: updLine });
    }, 'btn primary');
    const emptyMsg = el('p', 'dlg-msg');
    // 25차: 저장할 행이 없어도 고른 다른 항목(txt·링크 SHP·KSA 도로망·메시 총 연장)이 있으면 그것만 진행한다.
    function syncGo() {
      if (ksaOnly) return (go.disabled = !ksa.state.files.length);
      const chosen = chosenRows();
      syncSummary(chosen);
      const other = itemChoice && (!!meshResult || filesFor(chosen, mainResult, owNow).some((f) => f.kind !== 'boundary' && f.kind !== 'boundary_main'
        && !(bnd.state.bundle && f.kind === 'boundary_txt'))); // 바운더리 SHP를 골랐으면 그 txt는 행을 따라간다(행 0개면 안 올림 — 리뷰 M4)
      // 44차: 덮어쓸 종류의 새 바운더리가 0개면 막는다(지우기만 하게 되지 않게)
      const owEmpty = ['alley', 'main'].find((key) => owNow[key] && !chosen.some((r) => (r.kind === 'main') === (key === 'main')));
      go.disabled = !!owEmpty || (!chosen.length && !deleteBids().length && !other && !(addOnly && attrUpd.length));
      emptyMsg.textContent = owEmpty ? `덮어쓸 ${OW_LABEL[owEmpty]}가 없습니다 — 지금 것만 지우게 되어 가져올 수 없습니다` : !go.disabled ? '' : rows.length ? '추가할 바운더리를 하나 이상 골라 주세요' : addOnly ? '새로 추가할 바운더리가 없습니다' : '가져올 바운더리가 없습니다';
    }
    syncGo();
    for (const r of removes) r.check.addEventListener('change', syncGo);
    actions.append(button('다시 고르기', () => body.replaceChildren(form)), go);
    step.append(emptyMsg, actions);
    body.replaceChildren(step);
  }

  // 44차 확인 — 1) 무엇이 지워지는지 [계속]/[취소] 2) 바운더리를 덮어쓰면 도시 이름(또는 '덮어쓰기')을 쳐야 [덮어쓰기]가 켜진다
  // (되돌릴 수 없음). → null = 취소(아무것도 안 함), 아니면 친 글자(덮어쓰기 없음·링크만이면 '').
  async function confirmOverwrite(owSet) {
    // 리뷰 m6: txt를 안 고르면 그 종류의 지금 txt는 모두 옛 파일 — 개수를 미리 보인다
    const txtOld = { alley: txt.state.files.length ? 0 : have?.boundary_txt?.count ?? 0, main: mainTxt.state.files.length ? 0 : have?.boundary_main_txt?.count ?? 0, link: 0 };
    const kinds = ['alley', 'main', 'link'].filter((key) => owSet[key]).map((key) => ({ key, n: owN[key](), txtOld: txtOld[key] }));
    if (!kinds.length) return '';
    const yes = await askDialog('덮어쓰기 확인', [['취소', null, 'btn'], ['계속', true, 'btn danger']], owConfirmLines(kinds), 'ask-both', null, 'alertdialog');
    if (!yes) return null;
    return kinds.some((k) => k.key !== 'link') ? typedConfirm() : '';
  }

  function typedConfirm() {
    return new Promise((resolve) => {
      const d = el('dialog', 'dlg');
      d.setAttribute('role', 'alertdialog');
      d.setAttribute('aria-labelledby', 'imp-ow2-title');
      const t = el('h2', null, '되돌릴 수 없습니다');
      t.id = 'imp-ow2-title';
      let answer = null;
      const head = el('div', 'dlg-head');
      head.append(t, button('닫기', () => d.close()));
      const input = el('input');
      input.type = 'text';
      input.id = 'imp-ow-confirm';
      input.autocomplete = 'off';
      const lab = el('label', null, `확인하려면 도시 이름(${city.name}) 또는 "덮어쓰기"를 그대로 입력`);
      lab.htmlFor = input.id;
      const f = el('div', 'field');
      f.append(lab, input);
      const ok = button('덮어쓰기', () => {
        answer = input.value.trim().normalize('NFC');
        d.close();
      }, 'btn danger');
      ok.disabled = true;
      input.addEventListener('input', () => (ok.disabled = !owConfirmOk(input.value, city.name)));
      const actions = el('div', 'dlg-actions');
      actions.append(button('취소', () => d.close()), ok);
      const b = el('section', 'dlg-body dlg-step danger'); // [이 표 전체 삭제](boundary_edit.js)와 같은 모양
      b.append(el('p', 'dlg-text', '지운 바운더리와 진행 기록은 되살릴 수 없습니다(Drive 파일만 휴지통에서 30일 안에 되살릴 수 있음).'), f, actions);
      d.append(head, b);
      d.addEventListener('close', () => {
        d.remove();
        resolve(answer);
      });
      document.body.append(d);
      d.showModal();
      input.focus();
    });
  }

  // 덮어쓰는 종류의 새 파일 이름(서버가 이것 밖을 옛 파일로 잰다)
  const keepOf = (key) => job.files.filter((f) => owKeyOfFile(f.kind) === key && f.state !== 'empty').map((f) => f.name);

  // ---- 3단계: 저장 ----
  function startJob(rows, deleteBids, meshResult, mainResult, owSet = {}, confirm = '', lenMaps = [], attrUpd = { list: [], line: null }) {
    // 24차 새 바운더리만 추가: txt는 새로 넣는 bid 것만, 바운더리 SHP·txt는 Drive에 이미 있으면 덮지 않는다(create_only).
    // 링크 SHP(network)는 바운더리가 아니라 도시 전체 자산이라 예전처럼 바꾼다(지도가 넓어진 링크를 보게, 리뷰 I2).
    // KSA 도로망도 따로 고른 새 버전이라 예외(network_ksa_finish가 Drive md5와 맞는지 본다). 25차: 고른 항목·체크한 bid만.
    // 44차: 덮어쓰는 종류의 행은 따로 — 쌓기(boundaries_stage) 뒤 한 번에 확정(boundaries_overwrite). 나머지는 예전 저장 그대로.
    const owKinds = ['alley', 'main'].filter((key) => owSet[key]);
    const keyOfRow = (r) => (r.kind === 'main' ? 'main' : 'alley');
    const stageBody = (list) => ({ city_id: Number.MAX_SAFE_INTEGER, kind: 'alley', token: OW_PROBE, part: 9999, rows: list, action: 'boundaries_stage' });
    const ow = Object.fromEntries(owKinds.map((key) => [key, {
      token: crypto.randomUUID(), staged: 0, result: null,
      parts: splitByBytes(rows.filter((r) => keyOfRow(r) === key), stageBody, { maxItems: ROWS_PER_CALL, maxItemBytes: MAX_ROW_BYTES }).parts,
    }]));
    const { parts } = splitByBytes(rows.filter((r) => !owSet[keyOfRow(r)]), (list) => ({ city_id: Number.MAX_SAFE_INTEGER, rows: list, action: 'boundaries_upsert', keep_sheet_length: false }), { maxItems: ROWS_PER_CALL, maxItemBytes: MAX_ROW_BYTES });
    const files = filesFor(rows, mainResult, owSet).map((f) => ({ ...f, state: f.file.size === 0 ? 'empty' : 'wait', url: null, md5: null, frac: 0 }));
    job = {
      cityId: city?.id ?? null,
      addOnly, // boundaries_upsert add_only(이미 있는 bid는 서버도 한 번 더 뺀다)
      inserted: 0, // boundaries_add_only 응답 inserted 합 — 그 사이 다른 창이 넣은 bid는 빠질 수 있어 보낸 수와 다를 수 있다
      tryPart: -1, // 마지막으로 보낸 묶음 번호 — 같은 묶음을 다시 보내면(응답이 끊겼던 것) 서버는 inserted 0이라 묶음 크기로 센다(M2)
      probed: !addOnly, // 올리기 전에 서버가 boundaries_add_only를 아는지(옛 Edge면 400 — 아무것도 안 바꾸고 멈춤)
      name: city?.name ?? nameInput.value.trim().normalize('NFC'),
      stage: city ? 'files' : 'city',
      roadK: mainResult && !addOnly ? mainResult.roadK : null, // 메시·메인도로 바운더리를 골랐을 때만 도시 메인 등급을 바꾼다(새 바운더리만 추가는 안 바꿈)
      cityTried: false,
      ksa: ksa.state.files.length > 0, // 네 파일이 다 있을 때만 — 올린 뒤 network_ksa_finish로 도시 network_md5 저장
      files,
      parts, // boundaries_upsert 한 번에 보낼 행 묶음들(showResult가 바이트로 나눔)
      rowCount: parts.reduce((n, p) => n + p.length, 0),
      savedParts: 0, // 성공한 묶음 수 — 실패한 묶음은 [이어서 하기]가 같은 것을 다시 보낸다(bid 단위 멱등)
      saved: 0,
      deleteBids,
      // 메시 칸이 하나도 없으면(새 지역만) 총 연장은 안 정한다(바운더리 합) — 지역 이름은 그래도 저장.
      // 시트 연장을 그대로 두면 총 연장(출처 '시트')도 그대로 — 메시를 골랐어도 안 바꾼다.
      // 메시를 골랐으면 지역 이름은 저장하되 총 연장은 시트 값·출처 '시트' 그대로 다시 쓴다(시트 총 연장이 없으면 안 건드림).
      totalM: keepSheet() ? sheetTotal : meshResult && !meshResult.fallback ? meshResult.length_m : null,
      locals: meshResult && (!keepSheet() || sheetTotal != null) ? meshResult.locals : [],
      src: keepSheet() ? '시트' : '메시',
      keep: sheetOnly ? keepBox.checked : null, // boundaries_upsert keep_sheet_length(시트 도시만 보냄)
      // 시트 총 연장을 풀고 바운더리 합으로(보통 도시처럼) — 33차: 바운더리 행을 쓸 때만(txt·링크만 바꿀 땐 총 연장 그대로)
      clearTotal: sheetOnly && !keepBox.checked && !meshResult && rows.length > 0, // 리뷰 M2: 메인 SHP만 써도
      ow, // 44차 {alley|main: {token, parts, staged, result}}
      lenMaps, // 56차 끝에 len_map_set(실패해도 가져오기는 그대로 — 다음에 이름 짐작으로)
      // 56차 수정 1(I2): [추가]에서 연장만 바꿀 기존 바운더리(boundaries_attr_length, 200개씩) — 전체 다시 맞추기는 upsert가 이미 바꾼다
      // 63차: 링크 묶음 행은 link_idx가 커서 묶음을 바이트로도 나눈다(upsert와 같은 예산)
      attrParts: splitByBytes(attrUpd.list.map(({ from: _from, ...r }) => r), (list) => ({ city_id: Number.MAX_SAFE_INTEGER, rows: list, action: 'boundaries_attr_length' }), { maxItems: ROWS_PER_CALL, maxItemBytes: MAX_ROW_BYTES }).parts,
      attrSaved: 0,
      attrProbed: !attrUpd.list.length,
      attrLine: attrUpd.line,
      owLink: !!owSet.link,
      owProbed: !owKinds.length && !owSet.link, // 올리기 전에 서버가 덮어쓰기를 아는지(옛 Edge면 400 — 아무것도 안 바꾸고 멈춤)
      confirm, // 두 번째 확인에서 친 글자(서버가 다시 본다)
      // 리뷰 I1: 휴지통은 그 덮어쓰기 확정의 token으로만(서버가 최신 확정인지·그때 잰 옛 파일만 본다). 링크 token = link_overwrite 확정용.
      linkToken: owSet.link ? crypto.randomUUID() : null,
      linkDone: false,
      otherKey: owKinds.length === 1 ? (owKinds[0] === 'alley' ? 'main' : 'alley') : null,
      trash: [...owKinds, ...(owSet.link ? ['link'] : [])].map((key) => ({ key, done: false, trashed: 0, failed: 0, error: false, superseded: false })),
      error: null,
    };
    buildFileList();
    run();
  }

  const fileList = el('ul', 'imp-files');
  function buildFileList() {
    fileList.replaceChildren();
    for (const f of job.files) {
      const li = el('li', 'imp-file');
      f.stateEl = el('span', 'imp-file-state');
      f.retry = button('다시 시도', () => retryFile(f), 'btn sm');
      li.append(el('span', 'imp-file-name', f.name), f.stateEl, f.retry);
      fileList.append(li);
      setFile(f, f.state);
    }
  }

  const filesCount = el('span');
  const verifyLine = el('p', 'imp-line');
  function setFile(f, state, frac) {
    f.state = state;
    const pct = frac != null && (state === 'up' || state === 'md5') ? ` ${Math.floor(frac * 100)}%` : '';
    if (state !== 'fail') f.reason = null;
    f.stateEl.textContent = FILE_STATE[state] + pct + (state === 'fail' && f.reason ? ` (${f.reason})` : '');
    f.stateEl.className = `imp-file-state s-${state}`;
    f.retry.hidden = state !== 'fail' || busy;
    filesCount.textContent = `${job.files.filter((x) => FINISHED.has(x.state)).length}/${job.files.length}${etaText()}`;
  }

  // 파일 하나를 조각(UPLOAD_CHUNK_BYTES)씩 차례로 — 함수가 Drive로 중계한다(asset_chunk, Task 26: 브라우저의 Drive
  // 직접 PUT은 CORS로 막힘). 'done'은 Drive가 마지막 조각(또는 상태 질의)에 끝났다고 답했을 때만.
  // - 네트워크 오류·5xx: UPLOAD_RETRY_MS만큼 기다렸다 상태 질의부터 다시(자동, 기본 2초·5초 두 번).
  // - stale(세션 만료): asset_sessions로 새 주소를 받아 처음부터 — 한 번만.
  // - 그래도 실패면 'fail'. 상태 질의부터 실패했거나 같은 주소로 두 번째 포기면 주소를 버린다 — 죽은 세션을 계속
  //   붙잡지 않고 다음 [다시 시도]·[이어서 하기]가 새 주소를 받게. 아니면 주소를 남겨 받은 데부터 이어서.
  // 남은 바이트 ÷ 잰 속도(job.rate, 바이트/ms) — 속도를 아직 못 쟀으면 빈 문자열.
  function etaText() {
    if (!job.rate) return '';
    const left = job.files.filter((x) => !FINISHED.has(x.state)).reduce((n, x) => n + x.file.size - (x.sent ?? 0), 0);
    if (left <= 0) return '';
    return ` · 약 ${Math.max(1, Math.ceil(left / job.rate / 60_000))}분 남음`;
  }

  async function putFile(f) {
    setFile(f, 'up', 0);
    let renewed = false;
    let retries = 0;
    for (;;) {
      try {
        if (!f.url) {
          if (f.createOnly && f.kept === undefined) f.kept = false; // 여기까지 왔으면 올리는 파일 — 다시 받는 주소는 create_only 없이
          const [r] = await assetSessions([f]);
          if (r.skip) return setFile(f, 'done');
          f.url = r.url;
          f.urlFails = 0;
        }
        if (await sendFile(f)) return setFile(f, 'done');
        throw new Error('no_progress');
      } catch (e) {
        if (e?.code === 'stale' && !renewed) {
          renewed = true;
          f.url = null;
          continue;
        }
        if (transient(e) && retries < UPLOAD_RETRY_MS.length) {
          await sleep(UPLOAD_RETRY_MS[retries++]);
          continue;
        }
        f.urlFails = (f.urlFails ?? 0) + 1;
        if (e?.statusQuery || f.urlFails >= 2) {
          f.url = null;
          f.sentUrl = null;
          f.urlFails = 0;
        }
        return setFile(f, 'fail');
      }
    }
  }

  // 이 주소로 보낸 적이 있으면(자동 재시도·[다시 시도]·[이어서 하기]) 먼저 상태 질의(-1)로 Drive가 받은 데를 묻고 거기서부터.
  async function sendFile(f) {
    const size = f.file.size;
    let next = 0;
    if (f.sentUrl === f.url) {
      let r;
      try {
        r = await sendChunk({ url: f.url, start: -1, total: size });
      } catch (e) {
        if (e && typeof e === 'object') e.statusQuery = true;
        throw e;
      }
      if (r.done) return true;
      next = r.next;
    }
    f.sentUrl = f.url;
    f.sent = next;
    for (;;) {
      const start = next;
      const end = Math.min(start + (job.chunkBytes ?? CHUNK_FIRST), size);
      const t0 = performance.now();
      const r = await sendChunk({ url: f.url, start, total: size }, f.file.slice(start, end), (p) => {
        f.sent = start + p * (end - start);
        setFile(f, 'up', f.sent / size);
      });
      // 256 KiB 이상 조각만 잰다 — 작은 파일·꼬리 조각은 왕복 지연이 대부분이라 속도를 낮게 속인다.
      const ms = performance.now() - t0;
      if (end - start >= CHUNK_MIN) {
        job.chunkBytes = nextChunkSize(end - start, ms, CHUNK_MIN, UPLOAD_CHUNK_BYTES);
        job.rate = (end - start) / ms;
      }
      if (r.done) return true;
      if (!Number.isInteger(r.next) || r.next <= start || r.next > size) return false; // 앞으로 안 나아감 — 다음 시도는 상태 질의부터
      next = r.next;
      f.sent = next;
    }
  }

  // 다시 시도 중엔 busy — [이어서 하기]·다른 [다시 시도]·닫기가 같이 돌지 않게. 다 올라가면 이어서(Drive 확인부터) 진행.
  async function retryFile(f) {
    if (busy) return;
    setBusy(true);
    renderRun();
    await putFile(f);
    setBusy(false);
    if (job.stage === 'files' && job.files.every((x) => FINISHED.has(x.state))) run();
    else renderRun();
  }

  // files → asset_sessions(본문 바이트·600개씩 나눠) → files와 같은 순서의 결과 배열.
  async function assetSessions(files) {
    // create_only는 아직 첫 결과가 없거나(kept undefined) 그때 Drive에 있어 그대로 둔(kept) 파일만 — 이번에 올린 파일(kept false)은
    // 보통처럼 md5로 Drive 확인(R21)을 받는다(리뷰 I1).
    const descs = files.map((f) => ({ kind: f.kind, name: f.name, size: f.file.size, md5: f.md5, ...(f.createOnly && f.kept !== false ? { create_only: true } : {}) }));
    const { parts, tooBig } = splitByBytes(descs, (list) => ({ city_id: job.cityId, files: list, action: 'asset_sessions' }), { maxItems: FILES_PER_CALL });
    if (tooBig.length) throw Object.assign(new Error('bad_response'), { code: 'bad_request' }); // 파일 하나 설명이 200 KB — 사실상 없음
    const out = [];
    for (const part of parts) {
      const { results } = await call('asset_sessions', { city_id: job.cityId, files: part });
      if (!Array.isArray(results) || results.length !== part.length) throw Object.assign(new Error('bad_response'), { code: 'internal' });
      out.push(...results);
    }
    return out;
  }

  async function uploadFiles() {
    const todo = job.files.filter((f) => !FINISHED.has(f.state));
    for (const f of todo) {
      if (!f.md5) {
        setFile(f, 'md5', 0);
        f.md5 = await md5Blob(f.file, (d, t) => setFile(f, 'md5', d / t));
      }
      setFile(f, 'wait');
    }
    const need = todo.filter((f) => !f.url);
    const results = await assetSessions(need);
    need.forEach((f, j) => {
      if (f.createOnly && f.kept === undefined) f.kept = !!results[j].skip;
      if (results[j].skip) setFile(f, f.kept ? 'kept' : 'skip');
      else f.url = results[j].url;
    });
    await pool(todo.filter((f) => !FINISHED.has(f.state)), PUT_PARALLEL, putFile);
    let failed = job.files.filter((f) => f.state === 'fail').length;
    if (!failed) failed = await verifyDrive();
    if (failed) throw Object.assign(new Error('upload_failed'), { failed });
  }

  // R21: 올린 뒤 같은 목록으로 asset_sessions를 한 번 더 — 서버는 Drive에 같은 이름+md5가 있을 때만 skip을 준다.
  // skip이 아닌 파일은 실제로 빠졌거나 내용이 다른 것 → 실패(새로 받은 주소로 [다시 시도]). 전부 skip이어야 저장 단계로.
  async function verifyDrive() {
    verifyLine.textContent = 'Drive 확인 중…';
    try {
      const sent = job.files.filter((f) => f.state !== 'empty');
      const results = await assetSessions(sent);
      sent.forEach((f, j) => {
        if (results[j].skip) return;
        f.url = results[j].url;
        f.urlFails = 0;
        f.reason = 'Drive 내용이 다름';
        setFile(f, 'fail');
      });
    } finally {
      verifyLine.textContent = '';
    }
    return job.files.filter((f) => f.state === 'fail').length;
  }

  async function run() {
    if (busy) return;
    let lost = false;
    setBusy(true);
    job.error = null;
    renderRun();
    try {
      if (job.stage === 'city') {
        let r;
        try {
          r = await call('city_create', { name: job.name });
        } catch (e) {
          job.cityTried = true; // 이어서 하기 때는 앞 시도가 만든 도시라 existed:true가 정상
          throw e;
        }
        if (r.existed && !job.cityTried) throw new Error('city_exists');
        job.cityId = r.id;
        job.stage = 'files';
        renderRun();
      }
      if (job.stage === 'files') {
        if (!job.probed) {
          try {
            await call('boundaries_add_only', { city_id: job.cityId, rows: [] });
          } catch (e) {
            if (e?.code === 'bad_request') throw new Error('server_old');
            throw e;
          }
          job.probed = true;
        }
        if (!job.attrProbed) { // 56차: 서버가 boundaries_attr_length를 아는지(옛 Edge면 400 — 아무것도 안 바꾸고 멈춤)
          try {
            await call('boundaries_attr_length', { city_id: job.cityId, rows: [] });
          } catch (e) {
            if (e?.code === 'bad_request') throw new Error('server_old_attr');
            throw e;
          }
          job.attrProbed = true;
        }
        if (!job.owProbed) {
          try {
            await call('boundaries_stage', { city_id: job.cityId, kind: 'alley', token: OW_PROBE, part: 0, rows: [] });
          } catch (e) {
            if (e?.code === 'bad_request') throw new Error('server_old_ow');
            throw e;
          }
          job.owProbed = true;
        }
        await uploadFiles();
        // 21차: 링크 원본을 올렸으면 지도용 경량 파일도(뒤에서, 실패해도 가져오기는 그대로 — 관리자가 도시를 열면 다시 만든다).
        // 계산(매칭·연장·link_count)은 위에서 이미 원본으로 끝났다. 24차 새 바운더리만 추가에선 링크 SHP를 실제로 바꿨을 때만
        // (같은 내용이라 skip이면 Drive의 경량 파일이 그대로 맞다 — 63 MB를 다시 읽지 않는다).
        const net = job.files.filter((f) => f.kind === 'network');
        if (!job.addOnly || net.some((f) => f.state === 'done')) {
          // 리뷰 M6: 경량 파일(지도 표시용)을 못 만들면 결과 줄에 이유를 — 가져오기 자체는 그대로 끝난다
          compactFromFiles(job.cityId, net).then((e) => {
            if (!e) return;
            job.compactNote = `링크 경량 파일을 만들지 못했습니다: ${compactFailText(e)} — 도시 탭을 열거나 [도시 설정] [지금 만들기]로 다시`;
            if (job.stage === 'done') renderRun();
          });
        }
        job.stage = 'network';
        renderRun();
      }
      if (job.stage === 'network') {
        // 화면이 올리고 확인한 네 md5 — 서버는 Drive와 하나라도 다르면 network_mismatch(저장 값은 Drive에서).
        const md5 = Object.fromEntries(job.files.filter((f) => f.kind === 'network_ksa').map((f) => [f.name, f.md5]));
        if (job.ksa) await call('network_ksa_finish', { city_id: job.cityId, md5 });
        job.stage = 'road_k';
      }
      if (job.stage === 'road_k') {
        if (job.roadK) await call('city_set_main_road_k', { city_id: job.cityId, road_k: job.roadK });
        job.stage = 'overwrite';
      }
      // 44차: 새 파일은 위에서 다 올라가 Drive 확인까지 끝났다 → DB를 한 번에 바꾼다 → (맨 끝) 옛 Drive 파일 휴지통.
      if (job.stage === 'overwrite') {
        // 63차 리뷰: 링크 확정이 먼저 — 확정이 도시 링크 판(link_rev)을 올리므로, 이번에 함께 넣는 메인 링크 묶음이 새 판으로 찍히게
        if (job.linkToken && !job.linkDone) {
          job.owAt = 'link';
          await call('link_overwrite', { city_id: job.cityId, token: job.linkToken, keep: keepOf('link') });
          job.linkDone = true;
        }
        for (const [key, o] of Object.entries(job.ow)) {
          if (o.result) continue;
          while (o.staged < o.parts.length) {
            await call('boundaries_stage', { city_id: job.cityId, kind: key, token: o.token, part: o.staged, rows: o.parts[o.staged] });
            o.staged += 1;
            renderRun();
          }
          job.owAt = key;
          try {
            o.result = await call('boundaries_overwrite', { city_id: job.cityId, kind: key, token: o.token, parts: o.parts.length, confirm: job.confirm, keep: keepOf(key) });
          } catch (e) {
            if (e?.code === 'conflict') o.staged = 0; // 쌓아 둔 묶음이 없어짐(하루 지남) — 처음부터 다시 쌓는다(아직 아무것도 안 바뀜)
            throw e;
          }
          renderRun();
        }
        job.stage = 'save';
      }
      if (job.stage === 'save') {
        while (job.savedParts < job.parts.length) {
          const part = job.parts[job.savedParts];
          if (job.addOnly) {
            const retry = job.tryPart === job.savedParts;
            job.tryPart = job.savedParts;
            const r = await call('boundaries_add_only', { city_id: job.cityId, rows: part });
            job.inserted += retry ? part.length : r?.inserted ?? 0;
          } else {
            await call('boundaries_upsert', { city_id: job.cityId, rows: part, ...(job.keep != null ? { keep_sheet_length: job.keep } : {}) });
          }
          job.savedParts += 1;
          job.saved += part.length;
          renderRun();
        }
        while (job.attrSaved < job.attrParts.length) { // 같은 묶음을 다시 보내도 같은 값(멱등)
          await call('boundaries_attr_length', { city_id: job.cityId, rows: job.attrParts[job.attrSaved] });
          job.attrSaved += 1;
        }
        job.stage = 'delete';
      }
      if (job.stage === 'delete') {
        if (job.deleteBids.length) await call('boundaries_delete', { city_id: job.cityId, bids: job.deleteBids });
        job.stage = 'total';
      }
      if (job.stage === 'total') {
        if (job.locals.length) await call('city_set_total', { city_id: job.cityId, total_m: job.totalM, src: job.src, locals: job.locals });
        else if (job.clearTotal) await call('city_set_total', { city_id: job.cityId, total_m: null });
        job.stage = 'trash';
      }
      // 실패해도 멈추지 않는다 — DB·새 파일은 이미 맞다. 결과에 알리고 [휴지통 다시 시도](다음 덮어쓰기도 다시 옮긴다).
      // 63차 리뷰: 링크를 덮어썼으면 끝난 뒤의 옛 판 링크 묶음 수(이번에 다시 올린 묶음은 새 판) — 못 받으면 안내 없음
      if (job.stage === 'trash' && job.linkDone && job.linkStale === undefined) {
        job.linkStale = (await call('link_stale', { city_id: job.cityId }).catch((e) => {
          reportError('도시 가져오기 — 옛 링크 묶음 수(link_stale)', '옛 판 링크 묶음 수를 못 받았습니다(가져오기는 끝남)', errDetail(e)); // 12-17 점검
          return null;
        }))?.link_stale ?? 0;
      }
      if (job.stage === 'trash') {
        for (const t of job.trash) {
          if (t.done) continue;
          try {
            const r = await call('import_trash_old', { city_id: job.cityId, kind: t.key, token: t.key === 'link' ? job.linkToken : job.ow[t.key].token });
            t.trashed += r?.trashed ?? 0;
            t.failed = r?.failed ?? 0;
            t.error = false;
            t.done = !t.failed;
          } catch (e) {
            if (e?.code === 'superseded') [t.superseded, t.done] = [true, true]; // 그 뒤 다른 덮어쓰기 — 그쪽이 정리(남의 새 파일을 안 옮김)
            else {
              t.error = true;
              reportError('도시 가져오기 — 옛 파일 휴지통', '옛 파일을 휴지통으로 옮기지 못했습니다', errDetail(e)); // 12-17 점검
            }
          }
        }
        // 56차: 칸 고르기 기억 — 바운더리를 저장했을 때만(도시 id가 정해진 뒤). 옛 Edge(400)·끊김은 조용히 넘긴다.
        if (job.rowCount || Object.keys(job.ow).length || job.attrParts.length) {
          for (const lm of job.lenMaps ?? []) {
            await call('len_map_set', { city_id: job.cityId, kind: lm.kind, map: lm.map }).catch((e) => // 12-17 점검: 조용히 넘기되 관리자에게는
              reportError('도시 가져오기 — 칸 고르기 기억(len_map_set)', '칸 고르기를 저장하지 못했습니다(가져오기는 끝남)', errDetail(e)));
          }
        }
        job.stage = 'done';
      }
    } catch (e) {
      // Drive의 도로망 묶음이 확인 뒤 바뀌었거나 빠졌음 — 같은 finish를 다시 불러도 같은 409라 파일 단계로 되돌린다
      // ([이어서 하기] = Drive 확인 R21부터 다시, 같은 것은 skip이라 싸다).
      if (job.stage === 'network' && (e?.code === 'network_incomplete' || e?.code === 'network_mismatch')) job.stage = 'files';
      // 리뷰 R1-I1: 확정 직전 새 파일이 Drive에 없음(409 new_missing — 겹친 다른 덮어쓰기가 치움; superseded도 같게). 확정은
      // 안 됐다(DB·Drive 그대로). 같은 확정을 다시 불러도 같은 409라 그 종류 파일을 '대기'로 되돌려 파일 단계부터 다시 올린다.
      lost = job.stage === 'overwrite' && (e?.code === 'new_missing' || e?.code === 'superseded');
      if (lost) {
        for (const f of job.files) {
          if (owKeyOfFile(f.kind) !== job.owAt || f.state === 'empty') continue;
          Object.assign(f, { url: null, sentUrl: null, sent: 0 });
          setFile(f, 'wait');
        }
        job.stage = 'files';
      }
      job.error = lost ? OW_LOST_TEXT : apiError(e, job.stage);
    }
    setBusy(false);
    renderRun();
    if (lost && (await askDialog('새 파일이 없어졌습니다', [['취소', null, 'btn'], ['다시 올리기', true, 'btn primary']],
      '다른 덮어쓰기와 겹쳐 새 파일이 없어졌습니다 — 파일부터 다시 올립니다 (지금 데이터는 그대로입니다)', 'ask-both', true, 'alertdialog'))) run();
  }

  function renderRun() {
    const order = ['city', 'files', 'network', 'road_k', 'overwrite', 'save', 'delete', 'total', 'trash', 'done'];
    const owList = Object.entries(job.ow);
    const at = order.indexOf(job.stage);
    const stages = [
      city ? null : ['city', '도시 만들기', null],
      ['files', '파일 올리기', filesCount],
      job.ksa ? ['network', 'KSA 도로망 버전 저장', null] : null,
      job.roadK ? ['road_k', `메인도로 등급 ROAD_K ${job.roadK.join('·')} 저장`, null] : null,
      owList.length ? ['overwrite', `${owList.map(([key]) => OW_LABEL[key]).join('·')} 덮어쓰기`,
        `${owList.reduce((n, [, o]) => n + (o.result ? o.parts.length : o.staged), 0)}/${owList.reduce((n, [, o]) => n + o.parts.length, 0)}`] : null,
      ksaOnly || (itemChoice && !job.rowCount) ? null : ['save', job.addOnly ? '새 바운더리 추가' : '바운더리 저장', `${job.saved}/${job.rowCount}`],
      job.attrParts.length && itemChoice && !job.rowCount ? ['save', '기존 바운더리 연장 바꾸기', `${job.attrSaved}/${job.attrParts.length}`] : null,
      job.deleteBids.length ? ['delete', `사라진 바운더리 ${job.deleteBids.length}개 지우기`, null] : null,
      job.locals.length ? ['total', job.src === '시트' ? '전체 구역 지역 저장 (총 연장은 시트 값)' : job.totalM != null ? `전체 구역 연장 ${km(job.totalM)} km 저장` : '전체 구역 지역 저장 (바운더리 기준)', null] : null,
      job.clearTotal ? ['total', '총 연장을 바운더리 합으로', null] : null,
      job.trash.length ? ['trash', 'Drive 옛 파일 휴지통으로', null] : null,
    ].filter(Boolean);

    const step = el('div', 'dlg-step');
    const ol = el('ol', 'imp-stages');
    for (const [key, label, count] of stages) {
      const i = order.indexOf(key);
      const li = el('li', i < at ? 'st-done' : i === at ? (job.error ? 'st-stop' : 'st-now') : 'st-wait');
      li.append(el('span', 'st-label', label));
      if (count) li.append(' ', typeof count === 'string' ? el('span', null, count) : count);
      li.append(el('span', 'st-state', i < at ? '완료' : i === at ? (job.error ? '멈춤' : '진행 중') : '대기'));
      ol.append(li);
    }
    step.append(ol, fileList, verifyLine);
    for (const f of job.files) f.retry.hidden = f.state !== 'fail' || busy;

    const actions = el('div', 'dlg-actions');
    if (job.error) {
      const msg = el('p', 'dlg-msg', job.error);
      msg.setAttribute('role', 'alert');
      step.append(msg);
      actions.append(button('이어서 하기', () => run(), 'btn primary'));
    } else if (job.stage === 'done') {
      const up = job.files.filter((f) => f.state === 'done').length;
      const kept = job.files.filter((f) => f.state === 'kept' || f.state === 'skip').length;
      const parts = [ksaOnly ? 'KSA 도로망을 올렸습니다'
        : itemChoice && !job.rowCount && !job.deleteBids.length && !job.attrParts.length ? (owList.length ? owSummaryLine(job.ow, null) : `고른 항목만 바꿨습니다(파일 ${up}개 올림${kept ? `, ${kept}개는 Drive에 이미 있어 그대로` : ''} · 바운더리는 그대로)`)
        // 리뷰 m3: 바운더리를 덮어썼으면 종류마다 따로("골목길: 덮어씀 94→80개 · 메인도로: 3개 추가") — "(기존 바운더리는 그대로)"는 안 씀
        : owList.length ? owSummaryLine(job.ow, job.otherKey && { key: job.otherKey, n: job.addOnly ? job.inserted : job.rowCount, addOnly: job.addOnly })
          : job.addOnly ? `새 바운더리 ${job.inserted}개를 추가했습니다(기존 바운더리는 ${job.attrParts.length ? '연장만 바꿈' : '그대로'})` : `바운더리 ${job.rowCount}개를 저장했습니다`].filter(Boolean);
      if (job.deleteBids.length) parts.push(`${job.deleteBids.length}개를 지웠습니다`);
      if (itemChoice && !job.owLink && job.files.some((f) => f.kind === 'network' && f.state === 'done')) parts.push('링크 SHP를 새 파일로 바꿨습니다');
      // 44차: 덮어쓴 것·휴지통으로 옮긴 파일 수 — 한 줄씩
      const lines = [...(parts.length ? [parts.join(', ')] : []), ...(job.attrLine ? [job.attrLine] : []), ...owResultLines(job.trash)];
      const msg = el('div', 'imp-result');
      msg.setAttribute('role', 'status');
      for (const line of lines) msg.append(el('p', 'imp-summary', line));
      step.append(msg);
      const stale = linkStaleText(job.linkStale ?? 0);
      if (stale) step.append(Object.assign(el('p', 'imp-line imp-warn imp-link-stale', stale), { id: 'imp-link-stale' }));
      const trashFail = owTrashFailText(job.trash);
      if (trashFail) {
        step.append(el('p', 'imp-line imp-warn imp-trash-fail', trashFail));
        actions.append(button('휴지통 다시 시도', () => {
          job.stage = 'trash';
          run();
        }, 'btn'));
      }
      if (job.compactNote) step.append(el('p', 'field-note imp-compact-note', job.compactNote));
      actions.append(button('닫기', () => dlg.close(), 'btn primary'));
    }
    step.append(actions);
    body.replaceChildren(step);
  }

  body.append(form);
  document.body.append(dlg);
  dlg.showModal();
}
