// 기존 시트(엑셀→CSV) 기록을 한 번에 가져오는 대화상자 (설계서 §6-1). 바운더리 표 CSV·일일 조사거리 표
// CSV를 (하나만이어도) 골라 → [미리보기](parseCsv + lib/sheet.js로 행·오류·연장차이 계산, 아직 서버 호출
// 없음) → [가져오기](sheet_import를 본문 200 KB 미만·200행 이하씩 나눠서(lib/chunk.js, 바운더리 행 묶음 다음
// 일일 묶음), 실패하면 그 chunk부터 [이어서 하기] — 행 단위로
// 멱등이라 재전송해도 안전). city_import.js와 같은 이유로 document.body에 붙는다(main.js가 60초마다
// #app를 다시 그려도 그 영향을 안 받으려고).
// 5차 C: 실제 시트는 lib/sheet.js가 머리글 위치·날짜 형식을 알아서 찾지만, 사람 이름(USMAN 등 영문 표기)은
// 지금 활성 조사자 이름(우스만 등)과 글자가 달라 그대로는 안 매칭된다 — 미리보기에서 "그대로 두기 | 기존
// 사용자 중 선택" 선택지를 주고, 알고 있는 몇 개(NAME_ALIASES)는 미리 골라 둔다.
import { el, button } from './dom.js';
import { call } from '../api.js';
import { parseCsv } from '../lib/csv.js';
import { sheetBoundaryRows, sheetDailyRows, lengthMismatches } from '../lib/sheet.js';
import { km } from '../lib/format.js';
import { splitByBytes } from '../lib/chunk.js';
import { apiErrorText } from './errors.js';

const CHUNK_SIZE = 200; // 서버 MAX_SHEET_ROWS와 같다(app.ts)
const RESULT_GROUPS = [
  ['unknown_bids', '모르는 바운더리 ID'],
  ['unknown_names', '모르는 조사자 이름'],
  ['bad_rows', '효과 날짜가 역전돼 건너뜀'],
  ['too_big', '너무 커서 보내지 못함'],
];

// 실제 리야드 시트에서 쓰는 영문 표기 → 지금 쓰는 한글 이름(brief). 대소문자 무시.
export const NAME_ALIASES = { USMAN: '우스만', MALIK1: '말릭1', MALIK2: '말릭2' }; // ci/sheet.py·sheet_write.ts와 같게(공유 벡터 테스트)

/** 시트의 이름(assignee·daily name)들 중 지금 활성 조사자 목록(surveyors)에 없는 것만, 등장 순서로
 * 중복 없이 뽑는다. 이름 매칭 미리보기에서 선택지를 보여줄 대상. */
export function unmatchedNames(boundaryRows, dailyRows, surveyors) {
  const known = new Set(surveyors);
  const seen = new Set();
  const names = [];
  const add = (n) => {
    if (n && !known.has(n) && !seen.has(n)) {
      seen.add(n);
      names.push(n);
    }
  };
  for (const r of boundaryRows) add(r.assignee);
  for (const d of dailyRows) add(d.name);
  return names;
}

/** name(대소문자 무시)에 대한 NAME_ALIASES 매칭 결과. 그 별칭이 지금 surveyors(활성 사용자)에 실제로
 * 있을 때만 돌려준다(brief: "그 사용자가 있을 때") — 없으면 null(선택 UI의 기본값은 "그대로 두기'). */
export function aliasForName(name, surveyors) {
  const target = NAME_ALIASES[name.trim().toUpperCase()];
  return target && surveyors.includes(target) ? target : null;
}

/** 바운더리 시작·완료일 + 일일 날짜를 모두 모은 전체 날짜 범위(ISO 문자열 비교로 min~max). 날짜가
 * 하나도 없으면 null(미리보기에 줄 자체를 안 보여준다). */
export function dateRangeText(boundaryRows, dailyRows) {
  const dates = [];
  for (const r of boundaryRows) {
    if (r.start) dates.push(r.start);
    if (r.end) dates.push(r.end);
  }
  for (const d of dailyRows) dates.push(d.day);
  if (dates.length === 0) return null;
  dates.sort();
  return `${dates[0]} ~ ${dates[dates.length - 1]}`;
}

function apiError(e) {
  return apiErrorText(e, {
    forbidden: '관리자만 할 수 있습니다',
    not_found: '도시를 찾을 수 없습니다',
    too_large: '한 번에 보낼 수 있는 양을 넘었습니다',
    bad_request: '서버가 받지 않는 값이 있습니다',
  });
}

/**
 * CSV 바이트 → {text, encoding}. 먼저 UTF-8(BOM 있어도 자동 제거)로 읽고, U+FFFD(읽기 실패 표시)가
 * 있으면 엑셀이 내보낸 한글 CSV로 보고 EUC-KR로 다시 읽는다.
 */
export function decodeCsvBytes(buffer) {
  const utf8 = new TextDecoder('utf-8').decode(buffer);
  if (!utf8.includes('�')) return { text: utf8, encoding: 'UTF-8' };
  return { text: new TextDecoder('euc-kr').decode(buffer), encoding: 'EUC-KR' };
}

/** 바운더리 표 행(km 포함) → 체크박스용 총 연장(m)과, 연장이 없어 합계에서 빠지는 행 수. */
export function sheetTotalM(rows) {
  const withKm = rows.filter((r) => r.km != null);
  const noKmCount = rows.length - withKm.length;
  return { totalM: withKm.reduce((sum, r) => sum + r.km, 0) * 1000, noKmCount };
}

export function field(label, id, ...children) {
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

function fileInput(id) {
  const input = el('input');
  input.type = 'file';
  input.id = id;
  input.accept = '.csv';
  return input;
}

async function readTable(file) {
  const { text, encoding } = decodeCsvBytes(await file.arrayBuffer());
  return { table: parseCsv(text), encoding };
}

export function errorBox(title, errors) {
  const box = el('section', 'imp-problems');
  box.append(el('h3', null, `${title} ${errors.length}개`));
  const ids = el('div', 'imp-ids');
  for (const e of errors) ids.append(el('span', null, `${e.line}번째 줄: ${e.detail}`));
  box.append(ids);
  return box;
}

export function listBox(title, items) {
  const box = el('section', 'imp-problems');
  box.append(el('h3', null, `${title} ${items.length}개`));
  const ids = el('div', 'imp-ids');
  for (const v of items) ids.append(el('span', null, v));
  box.append(ids);
  return box;
}

/** 이름 매칭 선택지(시트 이름이 활성 조사자와 다를 때) — {box: 붙일 요소|null, nameMap: 원래 이름 → 고른 이름('' =
 * 그대로 두기)}. [시트에서 도시 만들기](sheet_city.js)도 같이 쓴다. */
export function nameMatchBox(boundaryRows, dailyRows, surveyors) {
  const nameMap = new Map();
  const unmatched = unmatchedNames(boundaryRows, dailyRows, surveyors);
  if (!unmatched.length) return { box: null, nameMap };
  const box = el('section', 'imp-problems');
  box.append(el('h3', null, `이름 매칭 ${unmatched.length}개`));
  unmatched.forEach((name, i) => {
    const select = el('select');
    select.id = `sheet-imp-name-${i}`;
    select.append(new Option('그대로 두기', ''));
    for (const s of surveyors) select.append(new Option(s, s));
    const alias = aliasForName(name, surveyors);
    select.value = alias ?? '';
    nameMap.set(name, select.value);
    select.addEventListener('change', () => nameMap.set(name, select.value));
    box.append(field(name, select.id, select));
  });
  return { box, nameMap };
}

/** sheet_import로 보낼 묶음과 결과 누적 칸 — 이름 매칭을 적용하고, 서버가 모르는 km은 뺀다. 바운더리 행 묶음 다음
 * 일일 묶음, 각 200행·본문 200 KB 이하(lib/chunk.js). sendSheetChunks가 이어서 보낸다. */
export function sheetJob(cityId, boundaryRows, dailyRows, nameMap = new Map()) {
  const mapName = (n) => (n == null ? null : nameMap.get(n) || n); // ''(그대로 두기)·매칭 없음 → 원래 이름
  const sendRows = boundaryRows.map(({ km: _km, assignee, ...r }) => ({ ...r, assignee: mapName(assignee) }));
  const mappedDaily = dailyRows.map((d) => ({ ...d, name: mapName(d.name) }));
  const bodyOf = (key) => (list) => ({ city_id: cityId, rows: [], daily: [], [key]: list, action: 'sheet_import' });
  const b = splitByBytes(sendRows, bodyOf('rows'), { maxItems: CHUNK_SIZE });
  const d = splitByBytes(mappedDaily, bodyOf('daily'), { maxItems: CHUNK_SIZE });
  const chunks = [...b.parts.map((rows) => ({ rows, daily: [] })), ...d.parts.map((daily) => ({ rows: [], daily }))];
  return {
    chunks,
    chunkCount: chunks.length,
    sent: 0,
    updated: 0,
    daily: 0,
    unknown_bids: [],
    unknown_names: [],
    bad_rows: [],
    too_big: [...b.tooBig.map((r) => r.bid), ...d.tooBig.map((x) => `${x.day} ${x.name}`)], // 칸 길이 제한상 사실상 없음
  };
}

/** job(sheetJob)의 남은 묶음을 차례로 보낸다. 성공한 뒤에만 sent를 올려서, 실패하면 그 묶음부터 다시(행 단위 멱등). */
export async function sendSheetChunks(job, cityId, onProgress = () => {}) {
  while (job.sent < job.chunkCount) {
    const { rows, daily } = job.chunks[job.sent];
    const r = await call('sheet_import', { city_id: cityId, rows, daily });
    job.updated += r.updated;
    job.daily += r.daily;
    job.unknown_bids.push(...r.unknown_bids);
    job.unknown_names.push(...r.unknown_names);
    job.bad_rows.push(...r.bad_rows);
    job.sent += 1;
    onProgress();
  }
}

/** 결과 묶음(모르는 bid·이름 등) — 있는 것만 상자로. */
export function resultGroups(job) {
  const out = [];
  for (const [key, title] of RESULT_GROUPS) {
    const items = [...new Set(job[key])];
    if (items.length) out.push(listBox(title, items));
  }
  return out;
}

/**
 * 대화상자를 연다. city = {id, name}, sheetImportedAt = dashboard가 돌려준 ISO 문자열|null(R9 경고),
 * boundaries = 지금 도시의 바운더리 목록([{bid, length_m}, …] — lengthMismatches용), surveyors = 지금 활성
 * 조사자 이름 목록(dash.surveyors — 이름 매칭 선택지·별칭 미리선택에 쓴다). onDone()은 가져오기를
 * 한 번이라도 끝낸 뒤 대화상자를 닫을 때 부른다(대시보드 다시 불러오기).
 */
export function openSheetImport({ city, sheetImportedAt = null, boundaries = [], surveyors = [], onDone = () => {} }) {
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'sheet-imp-title');
  const title = el('h2', null, `${city.name} 시트 기록 가져오기`);
  title.id = 'sheet-imp-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  head.append(title, closeBtn);
  const body = el('div', 'dlg-body');
  dlg.append(head, body);

  let job = null;
  let busy = false;
  let imported = false; // 한 번이라도 끝까지 성공해야 onDone(대시보드 새로 불러오기)
  const setBusy = (v) => {
    busy = v;
    closeBtn.disabled = v;
  };
  dlg.addEventListener('cancel', (e) => busy && e.preventDefault()); // 보내는 중 Esc로 닫히지 않게
  dlg.addEventListener('close', () => {
    dlg.remove();
    if (imported) onDone();
  });

  // ---- 1단계: CSV 고르기 ----
  const form = el('div', 'dlg-step');
  let bndFile = null;
  let dailyFile = null;

  const bndInput = fileInput('sheet-imp-bnd');
  const bndNote = el('p', 'field-note');
  bndInput.addEventListener('change', () => {
    bndFile = bndInput.files[0] ?? null;
    setNote(bndNote, bndFile ? bndFile.name : '', false);
  });
  const dailyInput = fileInput('sheet-imp-daily');
  const dailyNote = el('p', 'field-note');
  dailyInput.addEventListener('change', () => {
    dailyFile = dailyInput.files[0] ?? null;
    setNote(dailyNote, dailyFile ? dailyFile.name : '', false);
  });

  const formMsg = el('p', 'dlg-msg');
  formMsg.setAttribute('role', 'alert');
  const previewBtn = button('미리보기', () => preview(), 'btn primary');
  const formActions = el('div', 'dlg-actions');
  formActions.append(previewBtn);
  form.append(
    field('바운더리 표 CSV (선택)', 'sheet-imp-bnd', bndInput, bndNote),
    field('일일 조사거리 표 CSV (선택)', 'sheet-imp-daily', dailyInput, dailyNote),
    formMsg,
    formActions,
  );

  async function preview() {
    if (!bndFile && !dailyFile) {
      formMsg.textContent = 'CSV 파일을 하나 이상 골라 주세요';
      return;
    }
    formMsg.textContent = '';
    previewBtn.disabled = true;
    try {
      let boundary = null;
      let daily = null;
      if (bndFile) {
        const { table, encoding } = await readTable(bndFile);
        const { rows, errors, warnings } = sheetBoundaryRows(table);
        boundary = { rows, errors, warnings, encoding };
      }
      if (dailyFile) {
        const { table, encoding } = await readTable(dailyFile);
        const { daily: rows, errors, warnings } = sheetDailyRows(table);
        daily = { rows, errors, warnings, encoding };
      }
      showPreview(boundary, daily);
    } catch {
      formMsg.textContent = '파일을 읽지 못했습니다';
    } finally {
      previewBtn.disabled = false;
    }
  }

  // ---- 2단계: 미리보기 ----
  function showPreview(boundary, daily) {
    const boundaryRows = boundary?.rows ?? [];
    const dailyRows = daily?.rows ?? [];
    const applyCount = boundaryRows.length + dailyRows.length;
    const step = el('div', 'dlg-step');

    step.append(el('p', 'imp-summary', `적용할 행 ${applyCount}개`));
    const parts = [];
    if (boundary) parts.push(`바운더리 ${boundaryRows.length}개(${boundary.encoding})`);
    if (daily) parts.push(`일일 ${dailyRows.length}개(${daily.encoding})`);
    const range = dateRangeText(boundaryRows, dailyRows);
    if (range) parts.push(`날짜 범위 ${range}`);
    step.append(el('p', 'imp-line', parts.join(' · ')));

    if (boundary?.errors.length) step.append(errorBox('바운더리 표 오류', boundary.errors));
    if (daily?.errors.length) step.append(errorBox('일일 조사거리표 오류', daily.errors));
    // 날짜 칸에 글자 메모가 섞인 행은 에러가 아니라 경고(brief 2차 수정) — 바운더리는 비고로 옮겨 행을
    // 살렸고, 일일은 그 행을 건너뛴 것뿐이니 참고로 보여준다.
    if (boundary?.warnings.length) step.append(errorBox('바운더리 표 경고', boundary.warnings));
    if (daily?.warnings.length) step.append(errorBox('일일 조사거리표 경고', daily.warnings));

    // 이름 매칭: 시트 이름이 지금 활성 조사자와 글자가 다르면(예: USMAN) "그대로 두기 | 기존 사용자 중
    // 선택"을 준다 — 알고 있는 별칭(NAME_ALIASES)은 그 사용자가 있을 때만 미리 선택해 둔다(brief).
    const { box: nameBox, nameMap } = nameMatchBox(boundaryRows, dailyRows, surveyors);
    if (nameBox) step.append(nameBox);

    const mismatches = boundary ? lengthMismatches(boundaryRows, boundaries) : [];
    if (mismatches.length) {
      const box = el('section', 'imp-problems');
      box.append(el('h3', null, `연장 차이 ${mismatches.length}개`));
      const ids = el('div', 'imp-ids');
      for (const m of mismatches) {
        ids.append(el('span', null, `${m.bid}: 시트 ${km(m.sheet_km * 1000)}km / 앱 ${km(m.app_km * 1000)}km`));
      }
      box.append(ids);
      step.append(box);
    }

    const totalCheck = el('input');
    totalCheck.type = 'checkbox';
    totalCheck.id = 'sheet-total-check';
    let totalInfo = { totalM: 0, noKmCount: 0 };
    if (boundaryRows.length) {
      totalInfo = sheetTotalM(boundaryRows);
      const lab = el('label', 'imp-check');
      lab.append(totalCheck, document.createTextNode(' 시트 연장 합계를 이 도시 총 연장으로'));
      step.append(lab);
      // 좁은 폭에서 체크박스 줄과 같이 끼면 읽기 힘들어 아래 줄로 따로(.field-note는 보통 블록으로 쓰는 요소).
      if (totalInfo.noKmCount) step.append(el('p', 'field-note', `연장 없는 행 ${totalInfo.noKmCount}개 — 합계에서 빠짐`));
    }

    if (sheetImportedAt) {
      // R9: 재가져오기 경고 — [가져오기] 버튼 앞에, load-banner와 같은 경고색(--wait) 재사용.
      step.append(el('div', 'load-banner', '이미 가져온 적이 있습니다. 다시 가져오면 시트 값으로 덮어씁니다'));
    }
    if (applyCount === 0) step.append(el('p', 'dlg-msg', '적용할 행이 없습니다'));

    const actions = el('div', 'dlg-actions');
    const go = button('가져오기', () => startJob(boundaryRows, dailyRows, totalCheck.checked, totalInfo.totalM, nameMap), 'btn primary');
    go.disabled = applyCount === 0;
    actions.append(button('다시 고르기', () => body.replaceChildren(form)), go);
    step.append(actions);
    body.replaceChildren(step);
  }

  // ---- 3단계: 보내기 ----
  function startJob(boundaryRows, dailyRows, applyTotal, totalM, nameMap = new Map()) {
    job = { ...sheetJob(city.id, boundaryRows, dailyRows, nameMap), stage: 'send', applyTotal, totalM, error: null }; // stage: 'send' → 'total' → 'done'
    run();
  }

  async function run() {
    if (busy) return;
    setBusy(true);
    job.error = null;
    renderRun();
    try {
      if (job.stage === 'send') {
        await sendSheetChunks(job, city.id, renderRun);
        job.stage = 'total';
      }
      if (job.stage === 'total') {
        if (job.applyTotal) await call('city_set_total', { city_id: city.id, total_m: job.totalM, src: '시트' });
        job.stage = 'done';
        imported = true;
      }
    } catch (e) {
      job.error = apiError(e);
    }
    setBusy(false);
    renderRun();
  }

  function renderRun() {
    const order = ['send', 'total', 'done'];
    const at = order.indexOf(job.stage);
    const stages = [
      ['send', '시트 반영', `${job.sent}/${job.chunkCount}`],
      job.applyTotal ? ['total', '총 연장 저장', null] : null,
    ].filter(Boolean);

    const step = el('div', 'dlg-step');
    const ol = el('ol', 'imp-stages');
    for (const [key, label, count] of stages) {
      const i = order.indexOf(key);
      const li = el('li', i < at ? 'st-done' : i === at ? (job.error ? 'st-stop' : 'st-now') : 'st-wait');
      li.append(el('span', 'st-label', label));
      if (count) li.append(' ', el('span', null, count));
      li.append(el('span', 'st-state', i < at ? '완료' : i === at ? (job.error ? '멈춤' : '진행 중') : '대기'));
      ol.append(li);
    }
    step.append(ol);

    const actions = el('div', 'dlg-actions');
    if (job.error) {
      const msg = el('p', 'dlg-msg', job.error);
      msg.setAttribute('role', 'alert');
      step.append(msg);
      actions.append(button('이어서 하기', () => run(), 'btn primary'));
    } else if (job.stage === 'done') {
      step.append(resultBlock());
      actions.append(button('닫기', () => dlg.close(), 'btn primary'));
    }
    step.append(actions);
    body.replaceChildren(step);
  }

  function resultBlock() {
    const box = el('div', 'dlg-step');
    const msg = el('p', 'imp-summary', `바운더리 ${job.updated}개, 일일 ${job.daily}개를 반영했습니다`);
    msg.setAttribute('role', 'status');
    box.append(msg);
    if (job.applyTotal) box.append(el('p', 'imp-line', `총 연장 ${km(job.totalM)}km 저장`));
    box.append(...resultGroups(job));
    return box;
  }

  body.append(form);
  document.body.append(dlg);
  dlg.showModal();
}
