// 6차 D: [시트에서 도시 만들기] — 조사가 끝난 도시(리야드 1차·2차)를 바운더리 SHP·도로망 없이 구글 시트 탭의
// 현황만으로 만든다(또는 이미 그렇게 만든 도시를 다시 맞춘다). 탭 고르기 → [미리보기](sheet_values 표를
// lib/sheet.js로 읽기, 이름 매칭은 sheet_import.js 것 그대로) → [만들기]: city_create → sheet_city_boundaries
// (폴리곤 없이 bid·연장, 서버가 sheet_only로 표시) → sheet_import(상태·조사자·날짜·비고·일일) → (골랐으면)
// 시트에 없는 바운더리 지우기 → city_set_total(시트 합계, 출처 '시트'). 실패하면 그 단계부터 [이어서 하기] —
// 단계마다 멱등. sheet_import.js와 같은 이유로 document.body에 붙는다.
import { el, button } from './dom.js';
import { call } from '../api.js';
import { sheetBoundaryRows, sheetDailyRows } from '../lib/sheet.js';
import { km } from '../lib/format.js';
import { apiErrorText } from './errors.js';
import { cityNameError } from './city_import.js';
import { errorBox, field, listBox, nameMatchBox, resultGroups, sendSheetChunks, sheetJob, sheetTotalM, dateRangeText } from './sheet_import.js';

const BND_CHUNK = 200; // 서버 MAX_BOUNDARY_ROWS와 같다(app.ts)
const NEW_CITY = '';

/** 시트 바운더리 행(km 포함) → sheet_city_boundaries 행(연장 km→m, mm 단위로 반올림), 그리고 지금 도시에 있는데 시트에 없는
 * bid들(existingBids — 새 도시면 []). 연장이 빈 행은 0 m. */
/** 시트 도시 다시 맞추기의 '시트에 없는 바운더리' 후보 — 폴리곤 없는 것만(7차: [바운더리·링크 넣기]로 SHP에서 들어온 bid는 시트에 없어도 지우라고 안 한다). */
export function unmappedBids(boundaries) {
  return boundaries.filter((b) => !b.polygon?.length && !Array.isArray(b.link_idx)).map((b) => b.bid); // 63차: 링크 묶음은 시트 것 아님
}

export function sheetCityPlan(boundaryRows, existingBids = []) {
  const rows = boundaryRows.map((r) => ({ bid: r.bid, length_m: Math.round((r.km ?? 0) * 1e6) / 1000 }));
  const inSheet = new Set(rows.map((r) => r.bid));
  return { rows, missing: existingBids.filter((b) => !inSheet.has(b)) };
}

/** 23차: 이름 단계 — 매칭에서 '그대로 두기'인 이름(names)과, 그 이름들 중 서버가 받은 것(ok = created+existed)으로 채울
 * 배정·일일 거리 행. 시트 글자 그대로 보낸다. */
export function sheetNameFill(nameMap, boundaryRows, dailyRows, ok) {
  const names = [...nameMap].filter(([, v]) => !v).map(([k]) => k);
  if (!ok) return { names };
  const set = new Set(ok);
  return {
    names,
    rows: boundaryRows.filter((r) => set.has(r.assignee)).map((r) => ({ bid: r.bid, assignee: r.assignee })),
    daily: dailyRows.filter((d) => set.has(d.name)),
  };
}

/** 리뷰 I2: sheet_city_users가 받지 않은 이름(다른 계정과 같은 이름 등) → 결과 경고 한 줄, 없으면 null. */
export function skippedNamesLine(skipped) {
  return skipped.length ? `시트 이름 ${skipped.length}개는 넣지 못했습니다(다른 계정 이름과 같거나, 100자를 넘거나, 쓸 수 없는 글자가 있음): ${skipped.join(', ')}` : null;
}

/** dashboard 응답에 sheet_only를 붙인다(지금 도시·도시 목록 각각) — ids = sheet_only_cities 결과. dash를 고쳐 그대로 돌려준다. */
export function withSheetOnly(dash, ids) {
  const set = new Set(ids);
  dash.sheet_only = dash.city_id != null && set.has(dash.city_id);
  for (const c of dash.cities ?? []) c.sheet_only = set.has(c.id);
  return dash;
}

function apiError(e) {
  return apiErrorText(e, {
    forbidden: '관리자만 할 수 있습니다',
    sheet_forbidden: '이 구글 시트를 읽을 권한이 없습니다',
    sheet_api_disabled: '구글 시트 API가 꺼져 있습니다',
    sheet_not_found: '시트 또는 탭을 찾지 못했습니다 — [설정]의 시트 ID를 확인해 주세요',
    sheet_failed: '구글 시트를 읽지 못했습니다 — 잠시 뒤 다시 시도해 주세요',
    not_found: '시트 탭 또는 도시를 찾을 수 없습니다',
    conflict: '지도(바운더리 SHP)가 있는 도시라 시트 도시로 바꿀 수 없습니다',
    too_large: '시트가 너무 큽니다',
    bad_request: '서버가 받지 않는 값이 있습니다',
    google_auth: '구글 연결이 끊겼습니다 — 관리자에게 알려 주세요',
  });
}

/** cities = dash.cities([{id, name, sheet_only}]), surveyors = 활성 조사자 이름, sheetId = settings.sheet_id(관리자
 * dashboard의 sheet_id — 없으면 서버 기본값). onDone(cityId) = 끝낸 뒤 닫을 때. */
export function openSheetCity({ cities = [], surveyors = [], sheetId = null, onDone = () => {} }) {
  const sid = sheetId ? { sheet_id: sheetId } : {};
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'sheet-city-title');
  const title = el('h2', null, '시트에서 도시 만들기');
  title.id = 'sheet-city-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  head.append(title, closeBtn);
  const body = el('div', 'dlg-body');
  dlg.append(head, body);

  let busy = false;
  let doneCityId = null;
  let job = null;
  const setBusy = (v) => {
    busy = v;
    closeBtn.disabled = v;
  };
  dlg.addEventListener('cancel', (e) => busy && e.preventDefault());
  dlg.addEventListener('close', () => {
    dlg.remove();
    if (doneCityId != null) onDone(doneCityId);
  });

  // ---- 1단계: 도시·탭 고르기 ----
  const form = el('div', 'dlg-step');
  const sheetCities = cities.filter((c) => c.sheet_only);
  const target = el('select');
  target.id = 'sheet-city-target';
  target.append(new Option('새 도시', NEW_CITY));
  for (const c of sheetCities) target.append(new Option(`${c.name} (다시 맞추기)`, String(c.id)));
  const nameInput = el('input');
  nameInput.id = 'sheet-city-name';
  nameInput.maxLength = 30;
  nameInput.autocomplete = 'off';
  const nameField = field('도시 이름', nameInput.id, nameInput);
  target.addEventListener('change', () => (nameField.hidden = target.value !== NEW_CITY));

  const tabSelect = el('select');
  tabSelect.id = 'sheet-city-tab';
  const tabNote = el('p', 'field-note', '시트 탭을 불러오는 중…');
  const formMsg = el('p', 'dlg-msg');
  formMsg.setAttribute('role', 'alert');
  const previewBtn = button('미리보기', () => preview(), 'btn primary');
  previewBtn.disabled = true;
  const reloadTabs = button('탭 다시 불러오기', () => loadTabs());
  reloadTabs.hidden = true;
  const formActions = el('div', 'dlg-actions');
  formActions.append(reloadTabs, previewBtn);
  form.append(
    sheetCities.length ? field('대상', target.id, target) : el('span'),
    nameField,
    field('시트 탭', tabSelect.id, tabSelect, tabNote),
    formMsg,
    formActions,
  );

  async function loadTabs() {
    reloadTabs.hidden = true;
    tabNote.textContent = '시트 탭을 불러오는 중…';
    tabNote.className = 'field-note';
    try {
      const { tabs } = await call('sheet_tabs', sid);
      tabSelect.replaceChildren(...tabs.map((t) => new Option(t.title, t.title)));
      tabNote.textContent = tabs.length ? '' : '시트에 탭이 없습니다';
      previewBtn.disabled = tabs.length === 0;
    } catch (e) {
      tabNote.textContent = apiError(e);
      tabNote.className = 'field-note err';
      reloadTabs.hidden = false;
    }
  }

  async function preview() {
    const existing = target.value === NEW_CITY ? null : sheetCities.find((c) => String(c.id) === target.value);
    const name = existing ? existing.name : nameInput.value.trim().normalize('NFC');
    const err = existing ? null : cityNameError(name, cities);
    formMsg.textContent = err ?? '';
    if (err) return;
    previewBtn.disabled = true;
    formMsg.textContent = '시트를 읽는 중…';
    try {
      const { values } = await call('sheet_values', { ...sid, tab: tabSelect.value });
      const boundary = sheetBoundaryRows(values);
      const daily = sheetDailyRows(values);
      const existingBids = existing ? unmappedBids((await call('dashboard', { city_id: existing.id })).boundaries) : [];
      formMsg.textContent = '';
      showPreview({ name, cityId: existing?.id ?? null, tab: tabSelect.value, boundary, daily, existingBids });
    } catch (e) {
      formMsg.textContent = apiError(e);
    } finally {
      previewBtn.disabled = false;
    }
  }

  // ---- 2단계: 미리보기 ----
  function showPreview({ name, cityId, tab, boundary, daily, existingBids }) {
    const step = el('div', 'dlg-step');
    const { rows, missing } = sheetCityPlan(boundary.rows, existingBids);
    const { totalM } = sheetTotalM(boundary.rows);
    const warnCount = boundary.warnings.length + daily.warnings.length;
    const errCount = boundary.errors.length + daily.errors.length;

    const summary = el('p', 'imp-summary', `${name} · 탭 ${tab}`);
    summary.id = 'sheet-city-summary';
    step.append(summary);
    const parts = [`바운더리 ${rows.length}개`, `일일 기록 ${daily.daily.length}개`, `오류 ${errCount}개`, `경고 ${warnCount}개`];
    const range = dateRangeText(boundary.rows, daily.daily);
    if (range) parts.push(`날짜 범위 ${range}`);
    const counts = el('p', 'imp-line', parts.join(' · '));
    counts.id = 'sheet-city-counts';
    step.append(counts, el('p', 'imp-line', `총 연장 ${km(totalM)}km (시트 합계로 저장)`));

    if (boundary.errors.length) step.append(errorBox('바운더리 표 오류', boundary.errors));
    if (daily.errors.length) step.append(errorBox('일일 조사거리표 오류', daily.errors));
    if (boundary.warnings.length) step.append(errorBox('바운더리 표 경고', boundary.warnings));
    if (daily.warnings.length) step.append(errorBox('일일 조사거리표 경고', daily.warnings));
    const { box: nameBox, nameMap } = nameMatchBox(boundary.rows, daily.daily, surveyors);
    if (nameBox) step.append(nameBox);
    // 끝난 도시라 떠난(앱에 없는) 조사자가 많다 — 23차: 계정은 만들지 않고 시트 이름 그대로 현황에 넣는다(로그인·명단엔 안 나옴).
    if (nameMap.size) {
      const box = el('section', 'imp-problems');
      box.append(el('h3', null, `앱에 없는 이름 ${nameMap.size}명`));
      const ids = el('div', 'imp-ids');
      ids.id = 'sheet-city-names';
      for (const n of nameMap.keys()) ids.append(el('span', null, n));
      box.append(ids, el('p', 'field-note', '계정은 만들지 않고 시트 이름 그대로 현황에 넣습니다 — 위 이름 매칭에서 다른 사람을 고른 이름은 빼고 넣습니다'));
      step.append(box);
    }

    const delCheck = el('input');
    delCheck.type = 'checkbox';
    delCheck.id = 'sheet-city-delete';
    if (missing.length) {
      step.append(listBox('시트에 없는 바운더리', missing));
      const lab = el('label', 'imp-check');
      lab.append(delCheck, document.createTextNode(` 시트에 없는 바운더리 ${missing.length}개 지우기`));
      step.append(lab);
    }
    if (rows.length === 0) step.append(el('p', 'dlg-msg', '가져올 바운더리가 없습니다'));

    const actions = el('div', 'dlg-actions');
    const go = button(cityId == null ? '만들기' : '다시 맞추기', () => {
      job = {
        name, tab, cityId, cityTried: false, stage: cityId == null ? 'city' : 'bnd',
        bndRows: rows, bndSent: 0, del: delCheck.checked ? missing : [], totalM,
        sheet: null, boundary, daily, nameMap, inactive: nameMap.size > 0, registered: [], nameSkipped: [], error: null,
      };
      run();
    }, 'btn primary');
    go.disabled = rows.length === 0;
    actions.append(button('다시 고르기', () => body.replaceChildren(form)), go);
    step.append(actions);
    body.replaceChildren(step);
  }

  // ---- 3단계: 보내기 ----
  async function run() {
    if (busy) return;
    setBusy(true);
    job.error = null;
    render();
    try {
      if (job.stage === 'city') {
        let r;
        try {
          r = await call('city_create', { name: job.name });
        } catch (e) {
          job.cityTried = true; // 이어서 하기 때는 앞 시도가 만든 도시라 existed:true가 정상
          throw e;
        }
        if (r.existed && !job.cityTried) throw Object.assign(new Error('city_exists'), { code: 'city_exists' });
        job.cityId = r.id;
        job.stage = 'bnd';
        render();
      }
      if (job.stage === 'bnd') {
        while (job.bndSent < job.bndRows.length) {
          await call('sheet_city_boundaries', { city_id: job.cityId, rows: job.bndRows.slice(job.bndSent, job.bndSent + BND_CHUNK) });
          job.bndSent = Math.min(job.bndRows.length, job.bndSent + BND_CHUNK);
          render();
        }
        job.sheet = sheetJob(job.cityId, job.boundary.rows, job.daily.daily, job.nameMap);
        job.stage = 'send';
      }
      if (job.stage === 'send') {
        await sendSheetChunks(job.sheet, job.cityId, render);
        job.stage = 'inactive';
      }
      if (job.stage === 'inactive') {
        if (job.inactive) await fillInactive();
        job.stage = 'delete';
      }
      if (job.stage === 'delete') {
        if (job.del.length) await call('boundaries_delete', { city_id: job.cityId, bids: job.del });
        job.stage = 'total';
      }
      if (job.stage === 'total') {
        await call('city_set_total', { city_id: job.cityId, total_m: job.totalM, src: '시트' });
        // 11차 B: 가져온 탭 = 이 도시의 [시트 업로드] 탭(다시 맞추기면 마지막에 고른 탭으로)
        await call('city_set_sheet_tab', { city_id: job.cityId, tab: job.tab });
        job.stage = 'done';
        doneCityId = job.cityId;
      }
    } catch (e) {
      job.error = e.code === 'city_exists' ? '같은 이름의 도시가 이미 있습니다' : apiError(e);
    }
    setBusy(false);
    render();
  }

  // 이름 매칭에서 '그대로 두기'인 이름만 이름표(계정 아님 — 23차, 이미 있으면 그대로)로 두고, sheet_import가 건너뛴 그 이름의
  // 배정·일일 거리를 sheet_city_inactive로 채운다. 단계 전체가 멱등이라 [이어서 하기]는 처음부터 다시 한다.
  async function fillInactive() {
    const { names } = sheetNameFill(job.nameMap);
    const { created, existed, skipped } = await call('sheet_city_users', { names });
    job.nameSkipped = skipped;
    const ok = new Set([...created, ...existed]);
    const { rows, daily } = sheetNameFill(job.nameMap, job.boundary.rows, job.daily.daily, ok);
    for (let i = 0; i < Math.max(rows.length, daily.length); i += BND_CHUNK) {
      await call('sheet_city_inactive', { city_id: job.cityId, rows: rows.slice(i, i + BND_CHUNK), daily: daily.slice(i, i + BND_CHUNK) });
    }
    job.registered = [...ok];
    job.sheet.unknown_names = job.sheet.unknown_names.filter((n) => !ok.has(n)); // 넣었으니 '모르는 이름'에서 뺀다
  }

  function render() {
    const order = ['city', 'bnd', 'send', 'inactive', 'delete', 'total', 'done'];
    const at = order.indexOf(job.stage);
    const stages = [
      ['city', '도시 만들기', null],
      ['bnd', '바운더리 저장', `${job.bndSent}/${job.bndRows.length}`],
      ['send', '현황·일일 거리 반영', job.sheet ? `${job.sheet.sent}/${job.sheet.chunkCount}` : null],
      job.inactive ? ['inactive', '앱에 없는 이름을 시트 그대로 넣기', null] : null,
      job.del.length ? ['delete', `시트에 없는 바운더리 ${job.del.length}개 지우기`, null] : null,
      ['total', '총 연장 저장', null],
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
      const msg = el('p', 'imp-summary', `${job.name}: 바운더리 ${job.bndRows.length}개, 일일 ${job.sheet.daily}개를 반영했습니다`);
      msg.setAttribute('role', 'status');
      step.append(msg, el('p', 'imp-line', `총 연장 ${km(job.totalM)}km 저장`));
      if (job.registered.length) step.append(el('p', 'imp-line', `시트 이름 그대로 넣은 조사자 ${job.registered.length}명(계정 없음)`));
      const skippedLine = skippedNamesLine(job.nameSkipped);
      if (skippedLine) step.append(el('p', 'imp-line imp-warn', skippedLine));
      step.append(...resultGroups(job.sheet));
      actions.append(button('닫기', () => dlg.close(), 'btn primary'));
    }
    step.append(actions);
    body.replaceChildren(step);
  }

  body.append(form);
  document.body.append(dlg);
  dlg.showModal();
  loadTabs();
}
