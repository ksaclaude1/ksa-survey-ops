// Task 25: [도시 설정] 대화상자(관리자, header.js 탭 줄 메뉴) — 이름 바꾸기 · 조사기간(메인도로·골목길 하나) · 총 연장 · 시트 업로드 탭 · KSA 도로망 · 도시 삭제를
// 한곳에. dashboard.js openPeriodDialog와 같은 이유로 document.body에 붙고, 저장 성공 뒤엔 dash를 고치지 않고
// REFRESH_EVENT만 쏜다(main.js가 지금의 current로 다시 불러온다). 조사기간은 기존 대화상자를 그대로 연다.
import { km, mmdd } from '../lib/format.js';
import { call } from '../api.js';
import { el, button, notice, askDialog } from './dom.js';
import { apiErrorText } from './errors.js';
import { openPeriodDialog, parseSheetUrl, REFRESH_EVENT } from './dashboard.js';
import { openCityImport, openReimport, driveLinks, driveLinkError } from './city_import.js';
import { buildCompact, compactFailText } from './linkcompact.js';
import { readLinkShp, shapeStop } from '../lib/linkmatch.js';
import { alleyRecalcPlan, alleyGeo, txtListState, txtToFetch } from '../lib/alleyrecalc.js';
import { prjKind, shpLonLatOk, PRJ_BAD_TEXT } from '../lib/attrlen.js';
import { splitByBytes, MAX_ROW_BYTES } from '../lib/chunk.js';
import { fetchTxtTexts, txtFailList } from '../lib/txtfetch.js';
import { txtPreview } from '../lib/ksatxt.js';
import { cityHolidayField } from './holidays.js';

/**
 * 47차 R1: 메인도로 등급에 골목 등급(4~9)이 있으면 그 등급은 메인이 이긴다 — [도시 설정]에 한 줄 경고.
 * 리뷰 M8: 메인 바운더리가 없는 도시는 가져오기·다시 계산이 4~9 전부를 골목으로 쓴다(R27 §3) — 매일 계산만 빼므로 그렇게 적는다.
 */
export const alleyOverlapWarning = (mainRoadK, hasMain = true) => {
  if (!(mainRoadK ?? []).some((k) => k >= 4 && k <= 9)) return null;
  return hasMain
    ? '메인도로 등급에 4~9가 들어 있어 골목길에서 빠집니다'
    : '메인도로 등급에 4~9가 들어 있어 매일 계산에서는 골목길에서 빠집니다(메인 바운더리가 없어 가져오기·다시 계산 연장에는 들어감)';
};

/** 리뷰 I1: txt 목록 문제 → 모달 문구(그래도 할지 묻는 건 'empty'뿐). */
export const TXT_EMPTY_TEXT = 'txt 파일을 하나도 못 찾았습니다 — txt로 정한 연장이 있었다면 다시 계산 값으로 바뀝니다';
export const TXT_ERROR_TEXT = 'Drive의 txt 목록을 읽지 못했습니다 — 아무것도 바꾸지 않았습니다';

// Drive 이름 바꾸기만 실패한 도시 → 그 전 이름(city id별). 이 페이지가 열려 있는 동안만 기억한다 — 대화상자를
// 닫았다 다시 열어 같은 이름으로 저장해도 old_name으로 실어 보내 이어서 바뀌게(서버는 그 이름의 도시가 지금
// 없을 때만 믿는다). 새로고침하면 잊는다 — 그땐 Drive에서 직접 이름을 바꿔야 한다.
const pendingRename = new Map();

function refresh() {
  document.dispatchEvent(new CustomEvent(REFRESH_EVENT));
}

function textField(label, id, value = '') {
  const input = document.createElement('input');
  input.type = 'text';
  input.id = id;
  input.value = value;
  input.autocomplete = 'off';
  const lab = document.createElement('label');
  lab.htmlFor = id;
  lab.textContent = label;
  const wrap = el('div', 'field');
  wrap.append(lab, input);
  return { wrap, input };
}

function msgLine() {
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  return msg;
}

/** dash = app_dashboard 응답(연 시점 값 — city_id·이름·조사기간·총 연장만 읽는다). */
export function openCitySettings(dash) {
  const city = dash.cities.find((c) => c.id === dash.city_id);
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'city-settings-title');
  const title = el('h2', null, '도시 설정');
  title.id = 'city-settings-title';
  const head = el('div', 'dlg-head');
  head.append(title, button('닫기', () => dlg.close()));

  const body = el('div', 'dlg-body dlg-step');
  body.append(renameSection(), periodSection(), holidaySection(), totalSection(), membersSection(), alleyLengthSection(), sheetTabSection(), videoSheetSection(), controlAmmanaSection(), networkSection(), linkCompactSection(), mainCalcSection(), deleteSection());
  dlg.append(head, body);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();

  function renameSection() {
    const sec = el('section', 'dlg-step');
    const field = textField('도시 이름', 'city-rename', city.name);
    const msg = msgLine();
    const go = button('이름 바꾸기', () => rename(field.input.value.trim()), 'btn primary');
    const actions = el('div', 'dlg-actions');
    actions.append(go);
    sec.append(el('h3', null, '이름 바꾸기'), field.wrap, msg, actions);

    // old_name = 연 시점 이름 — Drive 이름 바꾸기만 실패했을 때 [다시 시도]가 같은 값으로 다시 보내면 서버가
    // 이미 바뀐 SQL은 그대로 두고 옛 이름 밑에 남은 폴더만 마저 바꾼다.
    async function rename(name) {
      msg.replaceChildren();
      go.disabled = true;
      try {
        const oldName = pendingRename.get(city.id) ?? city.name;
        await call('city_rename', { city_id: city.id, name, old_name: oldName }, { key: 'city_rename' });
        pendingRename.delete(city.id);
        refresh();
        dlg.close();
      } catch (e) {
        go.disabled = false;
        if (e.code === 'drive_rename_failed') {
          if (!pendingRename.has(city.id)) pendingRename.set(city.id, city.name);
          refresh(); // 이름은 바뀌었다 — 탭에 새 이름이 보이게
          msg.append(
            document.createTextNode('이름은 바뀌었지만 Drive 폴더 이름을 못 바꿨습니다 — '),
            button('다시 시도', () => rename(name), 'btn sm'),
            el('br'),
            document.createTextNode('닫으면 Drive 폴더는 예전 이름에 남습니다 — [도시 설정]에서 같은 이름으로 다시 저장하면 이어서 바뀝니다'),
          );
          return;
        }
        msg.textContent = apiErrorText(e, {
          forbidden: '관리자만 할 수 있습니다',
          not_found: '도시를 찾을 수 없습니다',
          conflict: '같은 이름의 도시(또는 Drive 폴더)가 이미 있습니다',
          bad_request: '도시 이름에 쓸 수 없는 글자가 있습니다(1~30자)',
        });
      }
    }
    return sec;
  }

  // 13차: 메인도로·골목길 함께 조사기간 하나.
  function periodSection() {
    const sec = el('section', 'dlg-step');
    sec.append(el('h3', null, '조사기간'));
    const line = el('div', 'dlg-actions period-line');
    line.append(
      el('span', 'imp-line', `메인도로·골목길 · ${dash.period_from && dash.period_to ? `${mmdd(dash.period_from)} ~ ${mmdd(dash.period_to)}` : '미설정'}`),
      button('조사기간 바꾸기', () => {
        dlg.close();
        openPeriodDialog(dash);
      }),
    );
    sec.append(line);
    return sec;
  }

  // 12-18(사용자 「각 도시 휴무지정은 도시 설정에서」): 이 도시 휴무일(요일·지정 날짜) — 기본을 따르거나 따로
  function holidaySection() {
    const sec = el('section', 'dlg-step');
    sec.id = 'city-holidays';
    sec.append(el('h3', null, '휴무일'), cityHolidayField(dash));
    return sec;
  }

  function totalSection() {
    const sec = el('section', 'dlg-step');
    const set = dash.total_m != null;
    const line = el('p', 'imp-line', set ? `${km(dash.total_m)} km · 출처 ${dash.total_src ?? '–'}` : '미설정 — 바운더리 연장 합계를 씁니다');
    sec.append(el('h3', null, '총 연장'), line);
    // Task 26 B: 가져오기에서 고른 전체 구역 지역(읽기 전용 — 바꾸려면 바운더리 다시 가져오기)
    if (dash.locals?.length) sec.append(el('p', 'imp-line', `전체 구역 지역: ${dash.locals.join(', ')}`));
    if (!set) return sec;

    const msg = msgLine();
    const clear = button('해제', async () => {
      msg.textContent = '';
      clear.disabled = true;
      try {
        await call('city_set_total', { city_id: city.id, total_m: null }, { key: 'city_set_total' });
        line.textContent = '미설정 — 바운더리 연장 합계를 씁니다';
        clear.remove();
        refresh();
      } catch (e) {
        clear.disabled = false;
        msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', not_found: '도시를 찾을 수 없습니다' });
      }
    });
    const actions = el('div', 'dlg-actions');
    actions.append(clear);
    sec.append(msg, actions);
    return sec;
  }

  // 47차 R6: [골목길 연장 다시 계산] — 지금 폴리곤 + Drive 원본 링크 SHP(+ Drive txt)로 골목 바운더리 연장을 새 규칙으로 다시 재고,
  // 모달에서 전·후 합계를 보여 준 뒤 [저장]이면 가져오기와 같은 boundaries_upsert로 저장한다.
  // 리뷰 I1: txt 목록을 못 읽으면 멈추고, 비어 있으면 그래도 할지 묻는다. I6: txt 바운더리는 고른 링크 그대로 등급만 다시 센다(기본 켬).
  function alleyLengthSection() {
    const sec = el('section', 'dlg-step');
    sec.id = 'city-alley-length';
    sec.append(el('h3', null, '골목길 연장'),
      el('p', 'field-note', 'txt가 있는 바운더리는 txt에 적힌 링크 연장 그대로, txt가 없으면 ROAD_K 4~9(메인도로 등급 빼고) 링크 중 길이의 2/3 이상이 바운더리 안인 것(바운더리끼리 중복 없이)을 더합니다. 바운더리 SHP 속성 연장은 그대로 둡니다(다시 올릴 때만 바뀜).'));
    const warn = alleyOverlapWarning(dash.main_road_k, (dash.boundaries ?? []).some((b) => b.kind === 'main'));
    if (warn) sec.append(el('p', 'imp-line imp-warn', warn));
    const line = el('p', 'imp-line');
    line.setAttribute('role', 'status');
    const go = button('골목길 연장 다시 계산', run);
    if (dash.sheet_only) {
      go.disabled = true;
      line.textContent = '시트로 만든 도시는 시트 연장을 씁니다 — 다시 계산하지 않습니다';
    }
    const actions = el('div', 'dlg-actions');
    actions.append(go);
    sec.append(line, actions);
    const errText = (e) => apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', not_found: '도시를 찾을 수 없습니다', fallback: '다시 계산하지 못했습니다' });
    const stop = (text) => {
      go.disabled = false;
      line.textContent = text;
    };

    async function run() {
      go.disabled = true;
      const boundaries = dash.boundaries ?? [];
      line.textContent = 'Drive의 txt 목록 확인 중';
      let list = null;
      let listErr = null;
      try {
        list = await call('txt_files', { city_id: city.id }, { timeout: 60_000 });
      } catch (e) {
        listErr = e;
      }
      const state = txtListState({ list, error: listErr, boundaries });
      if (state === 'error') {
        stop('');
        await notice('다시 계산하지 않았습니다', [TXT_ERROR_TEXT, ...(listErr ? [errText(listErr)] : [])], { error: true });
        return;
      }
      if (state === 'empty') {
        const yes = await askDialog('txt 파일이 없습니다', [['취소', false], ['그래도 다시 계산', true, 'btn danger']], TXT_EMPTY_TEXT, 'ask-both', false, 'alertdialog');
        if (!yes) return stop('');
      }
      // 52차: txt_texts로 묶어 받는다 — 못 받은 것은 이름·이유를 모달에 남기고 [실패한 것만 다시 받기]
      const want = txtToFetch(list.alley, boundaries);
      const txtTexts = new Map();
      const txtMeta = new Map(); // 54차: 이름 → {encoding, bytes} — 형식이 틀린 txt의 실패 줄에 첫 줄·인코딩·크기
      const bidOf = new Map(want.map((w) => [w.name, w.bid.toLowerCase()]));
      const fetchTxt = async (names, show) => {
        const r = await fetchTxtTexts(call, city.id, 'boundary_txt', names, { onProgress: (d, n) => show(`Drive의 txt 받는 중 ${d}/${n}`) });
        for (const [name, t] of r.texts) txtTexts.set(bidOf.get(name), t);
        for (const [name, m] of r.meta) txtMeta.set(name, m);
        return r.failed;
      };
      const txtFailed = await fetchTxt(want.map((w) => w.name), (t) => (line.textContent = t));
      line.textContent = 'Drive의 링크 SHP 받는 중';
      let got;
      try {
        got = await driveLinks(city.id);
      } catch (e) {
        return stop(e?.message === 'no_drive_links' ? 'Drive에 이 도시 링크 SHP가 없습니다 — 먼저 링크 SHP를 올려 주세요' : driveLinkError(e));
      }
      line.textContent = '골목길 연장 계산 중';
      await new Promise((r) => setTimeout(r)); // 글이 먼저 그려지게(계산은 리야드급 1초 안팎)
      let links;
      try {
        links = readLinkShp(got.shp, got.dbf);
      } catch {
        return stop(`Drive의 링크 SHP(${got.name})를 읽지 못했습니다`);
      }
      const shapeMsg = shapeStop(links); // 리뷰 I5: 엔진과 같은 기준
      if (shapeMsg) return stop(shapeMsg);
      // 56차 보정 1: 좌표계 EPSG:4326만 — 다르면 멈추고, .prj가 없으면 4326으로 보고 모달에 한 줄
      const prj = prjKind(got.prj);
      if (prj === 'bad' || (prj === 'missing' && !shpLonLatOk(got.shp.slice(0, 100)))) return stop(`Drive의 링크 SHP(${got.name}): ${PRJ_BAD_TEXT}`);
      line.textContent = '';
      const plan = await recalcDialog({ boundaries, txtNames: list.alley, txtTexts, links, mainRoadK: dash.main_road_k }, { want, txtFailed, fetchTxt, shapeBad: links.shapeBad, prjMissing: prj === 'missing', txtDetail: (n) => txtPreview(txtTexts.get(bidOf.get(n)), txtMeta.get(n)) });
      if (!plan) return stop('');
      // 리뷰 M10: 그 사이 다른 창에서 폴리곤이 바뀌었으면(poly_rev) 옛 폴리곤으로 되돌리지 않게 멈춘다
      if (dash.poly_rev != null) {
        try {
          const now = await call('dashboard', { city_id: city.id, polygons: false });
          if (now?.poly_rev != null && now.poly_rev !== dash.poly_rev) {
            stop('');
            await notice('저장하지 않았습니다', '그 사이 바운더리가 바뀌었습니다 — 화면을 새로 고친 뒤 다시 계산해 주세요', { error: true });
            return;
          }
        } catch (e) {
          return stop(errText(e));
        }
      }
      line.textContent = '저장 중';
      const { parts, tooBig } = splitByBytes(plan.rows, (rows) => ({ city_id: city.id, rows, action: 'boundaries_upsert' }), { maxItems: 200, maxItemBytes: MAX_ROW_BYTES });
      let saved = 0;
      try {
        for (const part of parts) {
          await call('boundaries_upsert', { city_id: city.id, rows: part });
          saved += part.length;
        }
      } catch (e) {
        stop('');
        refresh();
        await notice('저장하지 못했습니다', [`${plan.rows.length}개 중 ${saved}개만 저장했습니다 — 다시 누르면 나머지를 다시 계산합니다`,
          apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', not_found: '도시를 찾을 수 없습니다' })], { error: true });
        return;
      }
      stop('');
      refresh();
      await notice('저장했습니다', [`골목길 연장 ${saved}개를 바꿨습니다 — 골목길 합계 ${km(plan.before_m)} km → ${km(plan.after_m)} km`,
        `골목길(RK4 제외) ${km(plan.after_m - plan.after_rk4_m)} km · RK4 ${km(plan.after_rk4_m)} km`,
        ...(tooBig.length ? [`도형이 너무 큰 ${tooBig.length}개는 보내지 못했습니다(${tooBig.map((r) => r.bid).slice(0, 5).join(', ')})`] : []),
        '매일 계산은 다음 실행부터 새 규칙으로 링크를 배정합니다']);
    }
    return sec;
  }

  /** 다시 계산 결과 모달 — 체크를 바꾸면 바로 다시 센다. → [저장]이면 그때의 plan, 취소·닫기면 null. */
  function recalcDialog(input, { want = [], txtFailed = new Map(), fetchTxt = null, shapeBad = 0, prjMissing = false, txtDetail } = {}) {
    return new Promise((resolve) => {
      const d = el('dialog', 'dlg');
      d.setAttribute('aria-labelledby', 'alley-recalc-title');
      const h = el('h2', null, '골목길 연장 다시 계산');
      h.id = 'alley-recalc-title';
      let answer = null;
      let plan = null;
      const geo = alleyGeo(input); // 체크와 무관 — 한 번만(리뷰 M6)
      const head = el('div', 'dlg-head');
      head.append(h, button('닫기', () => d.close()));
      const summary = el('p', 'imp-summary');
      summary.id = 'alley-recalc-summary';
      const detail = el('p', 'imp-line');
      detail.id = 'alley-recalc-detail';
      const check = (id, label, on) => {
        const c = document.createElement('input');
        c.type = 'checkbox';
        c.id = id;
        c.checked = on;
        const lab = el('label', 'imp-check');
        lab.append(c, document.createTextNode(` ${label}`));
        return [c, lab];
      };
      const [txtBox, txtLab] = check('alley-recalc-txt', 'txt 바운더리도 다시 셈', true);
      const txtLine = el('p', 'imp-line');
      txtLine.id = 'alley-recalc-txt-line';
      const [shp, shpLab] = check('alley-recalc-shp', 'SUM_LEN 출처도 다시 계산', false);
      // 52차: 못 읽은 txt는 이름·이유 하나하나(조용히 빠지지 않게) + 받기 실패만 [실패한 것만 다시 받기]
      const failBox = el('div', 'imp-txt-fail');
      failBox.id = 'alley-recalc-txt-fail';
      const failList = el('ul', 'imp-fail-list');
      const failMsg = el('p', 'imp-line');
      failMsg.setAttribute('role', 'status');
      const retry = button('실패한 것만 다시 받기', async () => {
        const names = txtFailList(plan.txt_bad, want, txtFailed).filter((f) => f.retry).map((f) => f.name);
        retry.disabled = true;
        save.disabled = true;
        const again = await fetchTxt(names, (t) => (failMsg.textContent = t));
        for (const n of names) txtFailed.delete(n);
        for (const [n, why] of again) txtFailed.set(n, why);
        failMsg.textContent = again.size ? `다시 받기: ${names.length - again.size}개 받음, ${again.size}개 또 실패` : `다시 받기: ${names.length}개 모두 받음`;
        retry.disabled = false;
        render();
      });
      retry.id = 'alley-recalc-txt-retry';
      failBox.append(failList, retry);
      const notes = [
        '완료된 바운더리는 완료 연장(done_m)이 그대로 고정됩니다 — 바뀌는 건 총 연장입니다.',
        '매일 계산은 다음 실행부터 새 규칙(ROAD_K 4~9, 길이 2/3, 바운더리끼리 중복 없이)으로 링크를 배정합니다.',
        ...(shapeBad ? [`모양 점이 LINK 길이와 맞지 않아 끝점 규칙으로 판정한 링크 ${shapeBad}개`] : []),
        ...(prjMissing ? ['Drive의 링크 SHP에 좌표계 파일(.prj)이 없어 EPSG:4326(WGS84)으로 봅니다'] : []),
      ].map((t) => el('p', 'field-note', t));
      const save = button('저장', () => {
        answer = plan;
        d.close();
      }, 'btn primary');
      const actions = el('div', 'dlg-actions');
      actions.append(button('취소', () => d.close()), save);
      // 51차: 골목길(RK4 제외)·RK4 전·후를 따로. RK4 = KPI와 같은 rk4Of(같은 출처 rk4_length_m ?? 엔진 rk4_total_m).
      const split = el('p', 'imp-line');
      split.id = 'alley-recalc-split';
      // 51차 진단(읽기만): 18,000 vs 기대 17,800 맞춰 보기 — txt 겹침·등급별·출처별. 열 때만 보이는 접는 칸.
      const diag = el('details', 'imp-diag');
      diag.id = 'alley-recalc-diag';
      const diagBody = el('div');
      diag.append(el('summary', null, '진단'), diagBody);
      const body = el('div', 'dlg-body');
      body.append(summary, split, txtLine, txtLab, failBox, failMsg, detail, shpLab, ...notes, diag, actions);
      d.append(head, body);
      const render = () => {
        plan = alleyRecalcPlan({ ...input, geo, includeShp: shp.checked, includeTxt: txtBox.checked });
        const s = plan.skipped;
        summary.textContent = `골목길 합계 ${km(plan.before_m)} km → ${km(plan.after_m)} km · 바뀌는 바운더리 ${plan.rows.length}개`;
        const miss = (n) => (n ? ` (RK4 못 나눈 ${n}개는 골목길에 포함)` : '');
        split.textContent = `골목길(RK4 제외) ${km(plan.before_m - plan.before_rk4_m)} km → ${km(plan.after_m - plan.after_rk4_m)} km · `
          + `RK4 ${km(plan.before_rk4_m)} km → ${km(plan.after_rk4_m)} km${miss(plan.after_missing)}`
          + (plan.rk4_only ? ` · 연장은 그대로, RK4만 채우는 ${plan.rk4_only}개` : '');
        const g = plan.diag;
        const src = [['attr', 'SHP 속성'], ['txt', 'txt'], ['match', '링크 매칭'], ['shp', 'SUM_LEN'], ['none', '연장 없음']]
          .map(([k, label]) => `${label} ${g.by_src[k].n}개 ${km(g.by_src[k].m)} km`);
        // 51차 보정 4: txt는 그대로 쓰므로 RK1~3이 들어 있을 수 있다 — 등급별로, 같은 바운더리를 도형(4~9·중복 없이)으로 쟀을 때와 나란히
        const ks = Object.keys(g.txt_k).map(Number).sort((x, y) => x - y);
        const low = ks.filter((k) => k >= 1 && k <= 3).reduce((o, k) => ({ n: o.n + g.txt_k[k].n, m: o.m + g.txt_k[k].m }), { n: 0, m: 0 });
        const kept = Object.keys(g.by_k).filter((k) => k !== 'other').map(Number).sort((x, y) => x - y);
        diagBody.replaceChildren(
          el('p', 'imp-line', `txt 두 곳 이상에 든 링크 ${g.overlap.links}개 · ${km(g.overlap.length_m)} km — 합계에 더 들어간 길이 ${km(g.overlap.extra_m)} km(그대로 둠)`),
          el('p', 'imp-line', `txt 안 RK1~3 링크 ${low.n}개 · ${km(low.m)} km — 등급별: ${ks.map((k) => `RK${k} ${g.txt_k[k].n}개 ${km(g.txt_k[k].m)}`).join(' · ') || '없음'}`),
          el('p', 'imp-line', `txt 바운더리 txt 합 ${km(g.txt_m)} km · 같은 바운더리를 도형(RK4~9, 중복 없이)으로 재면 ${km(g.txt_geo_m)} km`),
          el('p', 'imp-line', `등급별 골목길(다시 계산 뒤): ${kept.map((k) => `RK${k} ${km(g.by_k[k])}`).join(' · ') || '없음'} · 링크별 자료 없음 ${km(g.by_k.other)} km`),
          el('p', 'imp-line', `출처별 바운더리: ${src.join(' · ')}`),
        );
        [...diagBody.children].forEach((p, i) => (p.id = `alley-recalc-diag-${'abcde'[i]}`));
        txtLine.textContent = txtBox.checked
          ? `txt 바운더리 ${plan.txt}개: txt에 적힌 링크 그대로 다시 더함`
          : `txt 바운더리 ${plan.txt}개: 그대로 둠`;
        detail.textContent = [
          ...(s.attr ? [`SHP 속성 연장 ${s.attr}개 — 다시 올릴 때만 바뀜`] : []),
          ...(s.txtbad ? [`txt를 읽지 못한 ${s.txtbad}개 그대로(위 목록)`] : []),
          ...(shp.checked ? [] : [`SUM_LEN 출처 ${s.shp}개 그대로`]),
          ...(s.nomatch ? [`새 규칙으로 링크를 못 찾은 ${s.nomatch}개 그대로`] : []),
          ...(s.nopoly ? [`폴리곤 없는 ${s.nopoly}개 건너뜀`] : []),
        ].join(' · ');
        const fails = txtFailList(plan.txt_bad, want, txtFailed, txtDetail);
        failList.replaceChildren(...fails.map((f) => el('li', null, f.text)));
        failBox.hidden = !fails.length;
        retry.hidden = !fetchTxt || !fails.some((f) => f.retry);
        save.disabled = plan.rows.length === 0;
        save.textContent = plan.rows.length ? `저장 (${plan.rows.length}개)` : '바뀌는 것 없음';
      };
      shp.addEventListener('change', render);
      txtBox.addEventListener('change', render);
      render();
      d.addEventListener('close', () => {
        d.remove();
        resolve(answer);
      });
      document.body.append(d);
      d.showModal();
    });
  }

  // 12-17 「도시별로 투입 조사자를 지정 … 현장 조사, 영상 조사로 나눠서」 → 「좌우로 사각형 요소 배치해서 왼쪽에서 오른쪽으로 옮길 수 있게」
  // 왼쪽 = 아직 안 넣은 조사자, 오른쪽 = 현장 조사 · 영상 조사 두 칸(높이 고정, 넘치면 그 칸만 스크롤). 누르면 고르기(여러 명),
  // 가운데 버튼으로 옮기기, 두 번 누르기 = 바로 옮기기(왼쪽 → 현장, 오른쪽 → 빼기), 끌어서 칸 사이로도. 현장 = 조사자 계정만(서버가 본다),
  // 영상 = 계정 없는 이름도(직접 입력). 저장·삭제 응답(그 도시 명단 전체)으로 다시 그린다.
  function membersSection() {
    const sec = el('section', 'dlg-step');
    const msg = msgLine();
    const say = (text, ok = false) => {
      msg.className = ok ? 'lab' : 'dlg-msg';
      msg.textContent = text;
    };
    const errText = (e) => apiErrorText(e, {
      forbidden: '관리자만 할 수 있습니다', not_found: '도시나 그 사람을 찾을 수 없습니다', conflict: '이 도시에 이미 있는 이름입니다',
      bad_request: '현장 조사에는 사용자 목록의 조사자만 넣을 수 있습니다', fallback: '저장하지 못했습니다',
    });
    sec.append(el('h3', null, '조사자 현황'));
    if (!Array.isArray(dash.members)) {
      sec.append(el('p', 'lab', '서버(upload-session) 배포 뒤에 쓸 수 있습니다'));
      return sec;
    }
    let members = dash.members;
    let busy = false;
    const picked = new Set(); // 'u:이름'(왼쪽) · 'm:id'(오른쪽)
    const filter = el('input');
    filter.type = 'search';
    filter.placeholder = '이름 찾기';
    filter.setAttribute('aria-label', '사용자 이름 찾기');
    const box = (title, zone) => {
      const wrap = el('div', `mem-box mem-${zone}`);
      const head = el('div', 'mem-head');
      const list = el('div', 'mem-list');
      list.setAttribute('role', 'listbox');
      list.setAttribute('aria-multiselectable', 'true');
      list.setAttribute('aria-label', title);
      // 끌어 놓기: 이 칸으로
      list.addEventListener('dragover', (e) => { e.preventDefault(); list.classList.add('drop'); });
      list.addEventListener('dragleave', () => list.classList.remove('drop'));
      list.addEventListener('drop', (e) => {
        e.preventDefault();
        list.classList.remove('drop');
        const keys = JSON.parse(e.dataTransfer.getData('text/plain') || '[]');
        moveKeys(keys, zone);
      });
      wrap.append(head, list);
      return { wrap, head, list, title };
    };
    const left = box('사용자', 'left');
    const field = box('현장 조사', 'field');
    const video = box('영상 조사', 'video');
    left.wrap.insertBefore(filter, left.list);

    const item = (key, label, onDouble) => {
      const b = el('button', 'mem-item', label);
      b.type = 'button';
      b.draggable = true;
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', String(picked.has(key)));
      b.classList.toggle('on', picked.has(key));
      b.addEventListener('click', () => {
        picked.has(key) ? picked.delete(key) : picked.add(key);
        b.classList.toggle('on', picked.has(key));
        b.setAttribute('aria-selected', String(picked.has(key)));
        syncButtons();
      });
      b.addEventListener('dblclick', () => { picked.clear(); moveKeys([key], onDouble); });
      b.addEventListener('dragstart', (e) => {
        if (!picked.has(key)) { picked.clear(); picked.add(key); }
        e.dataTransfer.setData('text/plain', JSON.stringify([...picked]));
        e.dataTransfer.effectAllowed = 'move';
      });
      return b;
    };

    const toField = button('현장 조사 →', () => moveKeys([...picked].filter((k) => k.startsWith('u:') || isKind(k, 'video')), 'field'), 'btn sm');
    const toVideo = button('영상 조사 →', () => moveKeys([...picked].filter((k) => k.startsWith('u:') || isKind(k, 'field')), 'video'), 'btn sm');
    const back = button('← 빼기', () => moveKeys([...picked].filter((k) => k.startsWith('m:')), 'left'), 'btn sm');
    const mid = el('div', 'mem-mid');
    mid.append(toField, toVideo, back);
    const memberOf = (k) => members.find((m) => `m:${m.id}` === k);
    const isKind = (k, kind) => memberOf(k)?.kind === kind;
    function syncButtons() {
      const ks = [...picked];
      toField.disabled = busy || !ks.some((k) => k.startsWith('u:') || isKind(k, 'video'));
      toVideo.disabled = busy || !ks.some((k) => k.startsWith('u:') || isKind(k, 'field'));
      back.disabled = busy || !ks.some((k) => k.startsWith('m:'));
    }

    // 여러 명을 차례로(서버는 한 명씩) — 하나가 실패해도 나머지는 계속, 끝에 한 줄로 알린다
    async function moveKeys(keys, zone) {
      if (busy || !keys.length) return;
      busy = true;
      syncButtons();
      say('저장 중…', true);
      let ok = 0;
      let err = null;
      for (const k of keys) {
        const m = memberOf(k);
        const name = m ? m.name : k.slice(2);
        if ((m && zone === m.kind) || (!m && zone === 'left')) continue;
        try {
          members = zone === 'left'
            ? await call('city_member_delete', { city_id: city.id, id: m.id }, { key: 'city_member_delete' })
            : await call('city_member_save', { city_id: city.id, ...(m ? { id: m.id } : {}), name, kind: zone }, { key: 'city_member_save' });
          ok++;
        } catch (e) {
          err = `${name}: ${errText(e)}`;
        }
      }
      busy = false;
      picked.clear();
      draw();
      if (err) say(err);
      else say(ok ? `${ok}명 옮겼습니다` : '', true);
    }

    function draw() {
      const inCity = new Set(members.map((m) => m.name));
      const q = filter.value.trim();
      const free = (dash.surveyors_all ?? []).filter((n) => !inCity.has(n) && (!q || n.includes(q)));
      const fill = (b, rows, empty) => {
        b.head.replaceChildren(el('span', null, b.title), el('span', 'mem-count', `${rows.length}명`));
        b.list.replaceChildren(...(rows.length ? rows : [el('p', 'mem-empty', empty)]));
      };
      fill(left, free.map((n) => item(`u:${n}`, n, 'field')), q ? '찾는 이름이 없습니다' : '모두 넣었습니다');
      const of = (kind) => members.filter((m) => m.kind === kind).map((m) => item(`m:${m.id}`, m.name, 'left'));
      fill(field, of('field'), '비어 있으면 모든 조사자가 대시보드에 보입니다');
      fill(video, of('video'), '영상조사DB를 올리는 사람');
      syncButtons();
    }
    filter.addEventListener('input', draw);

    // 계정 없는 영상 조사자 — 직접 입력
    const typed = el('input');
    typed.type = 'text';
    typed.maxLength = 30;
    typed.placeholder = '직접 입력(계정 없는 영상 조사자)';
    typed.setAttribute('aria-label', '영상 조사자 직접 입력');
    const addTyped = () => {
      const n = typed.value.trim();
      if (!n) return say('이름을 넣어 주세요');
      if (members.some((m) => m.name === n)) return say('이 도시에 이미 있는 이름입니다');
      typed.value = '';
      return moveKeys([`u:${n}`], 'video');
    };
    typed.addEventListener('keydown', (e) => { if (e.key === 'Enter') addTyped(); });
    const typedRow = el('div', 'mem-typed');
    typedRow.append(typed, button('영상 조사에 추가', addTyped, 'btn sm'));

    const right = el('div', 'mem-right');
    right.append(field.wrap, video.wrap);
    const grid = el('div', 'mem-grid');
    grid.append(left.wrap, mid, right);
    const hint = el('p', 'lab mem-hint', '눌러서 고르고(여러 명) 가운데 버튼 · 두 번 누르면 바로 옮김 · 끌어서 칸 사이로도 됩니다. 현장 조사 명단이 있으면 대시보드 조사자 목록은 그 사람들만.');
    draw();
    sec.append(hint, grid, typedRow, msg);
    return sec;
  }

  // 174차: 영상조사 관리시트 탭 주소 — 영상조사DB 업로드가 끝날 때마다 이 탭의 `완료` 줄로 영상 조사 현황을 맞춘다.
  function videoSheetSection() {
    const sec = el('section', 'dlg-step');
    const input = el('input');
    input.id = 'city-video-sheet';
    input.type = 'url';
    input.placeholder = '영상조사_관리 탭 주소(…#gid=…)';
    const lab = el('label', null, '영상조사 시트 주소');
    lab.htmlFor = input.id;
    const wrap = el('div', 'field');
    wrap.append(lab, input);
    const msg = msgLine();
    const errText = (e) => apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', not_found: '도시를 찾을 수 없습니다', fallback: '저장하지 못했습니다' });
    const show = (v) => (input.value = v?.sheet_id ? `https://docs.google.com/spreadsheets/d/${v.sheet_id}/edit#gid=${v.gid}` : '');
    const say = (text, ok = false) => {
      msg.className = ok ? 'lab' : 'dlg-msg'; // 성공은 보통 글씨, 오류만 빨강
      msg.textContent = text;
    };
    const save = async (body, done) => {
      say('');
      try {
        show(await call('city_set_video_sheet', { city_id: city.id, ...body }, { key: 'city_set_video_sheet' }));
        say(done, true);
      } catch (e) {
        say(errText(e));
      }
    };
    const actions = el('div', 'dlg-actions');
    actions.append(
      button('끊기', () => save({ sheet_id: null, gid: null }, '연동을 껐습니다'), 'btn'),
      button('저장', () => {
        const p = parseSheetUrl(input.value.trim());
        if (!p) return say('구글 시트 주소가 아닙니다');
        if (p.gid === undefined) return say('탭 주소(#gid=…)를 넣어 주세요 — 영상조사_관리 탭을 연 주소');
        return save(p, '저장했습니다 — 다음 영상조사DB 업로드부터 반영');
      }, 'btn primary'),
    );
    sec.append(el('h3', null, '영상조사 시트'), wrap, actions, msg);
    // 늦게 온 저장값이 이미 입력한 칸을 덮지 않게 — 비어 있을 때만
    call('city_video_sheet', { city_id: city.id }).then((v) => !input.value && show(v), (e) => say(errText(e)));
    return sec;
  }

  // 11차 B: [시트 업로드]가 덮어쓸 기존 시트 탭. 고르면 바로 저장, 실패면 되돌린다. 시트에서 사라진 탭도 목록에 남겨 보인다.
  function sheetTabSection() {
    const sec = el('section', 'dlg-step');
    const select = el('select');
    select.id = 'city-sheet-tab';
    select.disabled = true;
    const lab = el('label', null, '연결된 시트 탭');
    lab.htmlFor = select.id;
    const wrap = el('div', 'field');
    wrap.append(lab, select);
    const msg = msgLine();
    sec.append(el('h3', null, '시트 업로드'), wrap, msg);
    let current = '';
    const errText = (e) => apiErrorText(e, {
      forbidden: '관리자만 할 수 있습니다',
      not_found: '도시를 찾을 수 없습니다',
      sheet_api_disabled: '구글 시트 API가 꺼져 있습니다',
      sheet_forbidden: '구글 시트 권한이 없습니다 — 시트를 회사 Gmail 계정과 공유했는지 확인',
      sheet_not_found: '시트를 찾지 못했습니다',
      fallback: '시트 탭을 불러오지 못했습니다',
    });
    Promise.all([
      call('city_sheet_tab', { city_id: city.id }),
      call('sheet_tabs', dash.sheet_id ? { sheet_id: dash.sheet_id } : {}),
    ]).then(([conf, { tabs }]) => {
      current = conf.sheet_tab ?? '';
      const titles = tabs.map((t) => t.title);
      select.replaceChildren(
        new Option('(연결 안 함)', ''),
        ...titles.map((t) => new Option(t, t)),
        ...(current && !titles.includes(current) ? [new Option(`${current} (시트에 없음)`, current)] : []),
      );
      select.value = current;
      select.disabled = false;
    }, (e) => (msg.textContent = errText(e)));
    select.addEventListener('change', async () => {
      msg.textContent = '';
      select.disabled = true;
      try {
        await call('city_set_sheet_tab', { city_id: city.id, tab: select.value || null }, { key: 'city_set_sheet_tab' });
        current = select.value;
      } catch (e) {
        select.value = current;
        msg.textContent = errText(e);
      } finally {
        select.disabled = false;
      }
    });
    return sec;
  }

  // 39차(사용자 "도시 별로 나누는 방식은 ⑥ 아마나"): 통제정보를 이 도시로 가져올 아마나. (자동) = 러너가 도시 이름으로 고른다
  // (ci/digging.py AMMANA_KEYWORDS). 목록 = 러너가 마지막으로 본 원본의 아마나 값·건수. 고르면 바로 저장(다음 받기부터), 실패면 되돌린다.
  function controlAmmanaSection() {
    const sec = el('section', 'dlg-step');
    const select = el('select');
    select.id = 'city-ci-ammana';
    select.dir = 'auto';
    select.disabled = true;
    const lab = el('label', null, '통제정보 아마나');
    lab.htmlFor = select.id;
    const wrap = el('div', 'field');
    wrap.append(lab, select);
    const note = el('p', 'field-note', '(자동) = 도시 이름으로 고릅니다(예: 제다 → جدة). 바꾸면 다음 받기부터 적용됩니다 — 오늘 바로 받으려면 관리자 [설정] → [지금 받기].');
    const msg = msgLine();
    sec.append(el('h3', null, '통제정보'), wrap, note, msg);
    let current = '';
    const errText = (e) => apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', not_found: '도시를 찾을 수 없습니다', fallback: '아마나 목록을 불러오지 못했습니다' });
    call('control_info_ammana', { city_id: city.id }).then((r) => {
      current = r.choice ?? '';
      const values = r.values ?? [];
      select.replaceChildren(
        new Option('(자동)', ''),
        ...values.map((v) => new Option(`${v.value} (${v.count}건)`, v.value)),
        ...(current && !values.some((v) => v.value === current) ? [new Option(`${current} (목록에 없음)`, current)] : []),
      );
      select.value = current;
      select.disabled = false;
      if (!values.length) note.textContent = '아직 받은 아마나 목록이 없습니다 — 통제정보를 한 번 받으면 채워집니다. (자동) = 도시 이름으로 고릅니다.';
    }, (e) => (msg.textContent = errText(e)));
    select.addEventListener('change', async () => {
      msg.textContent = '';
      select.disabled = true;
      try {
        await call('control_info_set_ammana', { city_id: city.id, value: select.value || null }, { key: 'control_info_set_ammana' });
        current = select.value;
        select.disabled = false;
        await notice('저장했습니다', `통제정보 아마나: ${current || '(자동)'} — 다음 받기부터 적용됩니다`); // 리뷰 m3: 결과는 대화상자
      } catch (e) {
        select.value = current;
        select.disabled = false;
        await notice('저장하지 못했습니다', apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', not_found: '도시를 찾을 수 없습니다', fallback: '저장하지 못했습니다 — 다시 시도해 주세요' }), { error: true });
      }
      select.focus();
    });
    return sec;
  }

  // Plan 4 T4 리뷰 M3: 바운더리 다시 가져오기 없이 KSA 도로망만 — 가져오기 대화상자의 도로망 전용 모드(같은 코드).
  function networkSection() {
    const sec = el('section', 'dlg-step');
    const line = el('p', 'imp-line', 'KSA 도로망: 확인 중');
    line.id = 'city-network-state';
    const actions = el('div', 'dlg-actions');
    actions.append(button('KSA 도로망 올리기', () => {
      dlg.close();
      openCityImport({ city, ksaOnly: true, onDone: refresh });
    }));
    // 7차: 시트로 만든 도시에 바운더리 SHP·링크를 나중에 — 헤더 [바운더리·링크 넣기]와 같은 화면.
    if (dash.sheet_only) actions.append(button('바운더리·링크 넣기', () => {
      dlg.close();
      openReimport(dash, refresh);
    }));
    sec.append(el('h3', null, 'KSA 도로망'), line, actions);
    call('network_ksa_status', { city_id: city.id }).then(
      ({ network_md5: md5 }) => (line.textContent = md5 ? `KSA 도로망: 있음 (${md5.slice(0, 8)})` : 'KSA 도로망: 없음'),
      (e) => (line.textContent = `KSA 도로망: ${apiErrorText(e, { forbidden: '관리자만 볼 수 있습니다', not_found: '도시를 찾을 수 없습니다', fallback: '확인하지 못했습니다' })}`),
    );
    return sec;
  }

  // 29차: 지도용 링크 경량 파일(.ksl)이 Drive에 있는지(원본과 맞는지) — 관리자가 직접 확인하고, 없거나 낡았으면 [지금 만들기]
  // (도시 탭을 여는 것과 같은 만들기: 원본 SHP·DBF를 받아 만들어 올린다). 결과·실패 이유는 이 줄에.
  function linkCompactSection() {
    const sec = el('section', 'dlg-step');
    const line = el('p', 'imp-line', '링크 경량 파일: 확인 중');
    line.id = 'city-link-compact-state';
    const make = button('지금 만들기', async () => {
      make.disabled = true;
      line.textContent = '링크 경량 파일: 만드는 중… (원본 링크 SHP를 받아 만듭니다)';
      try {
        await buildCompact(city.id, (t) => (line.textContent = `링크 경량 파일: ${t}`));
        await check();
      } catch (e) {
        line.textContent = `링크 경량 파일: 만들지 못했습니다 — ${compactFailText(e)}`;
      }
      make.disabled = false;
    });
    make.classList.add('city-link-make');
    make.hidden = true;
    const actions = el('div', 'dlg-actions');
    actions.append(make);
    sec.append(el('h3', null, '링크 경량 파일(지도 표시용)'), line, actions);
    const kb = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
    const when = (iso) => (iso ? ` · ${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '');
    async function check() {
      try {
        const r = await call('link_compact_status', { city_id: city.id });
        const text = {
          fresh: `있음 (${kb(r.size ?? 0)}${when(r.modified)})`,
          stale: `낡음 — 원본 링크 SHP가 바뀐 뒤 아직 안 만듦 (${kb(r.size ?? 0)}${when(r.modified)})`,
          old: `옛 판 — 링크 번호표가 없어 [일일 현황]에 센 링크가 안 보입니다. [지금 만들기] (${kb(r.size ?? 0)}${when(r.modified)})`, // 45차
          none: '없음 — 도시 탭을 열거나 [지금 만들기]',
          no_links: '올린 링크 SHP가 없습니다',
        }[r.state];
        line.textContent = `링크 경량 파일: ${text ?? r.state}`;
        make.hidden = r.state === 'fresh' || r.state === 'no_links';
      } catch (e) {
        line.textContent = `링크 경량 파일: ${apiErrorText(e, { forbidden: '관리자만 볼 수 있습니다', not_found: '도시를 찾을 수 없습니다', bad_request: '서버가 아직 29차 이전 판입니다', fallback: '확인하지 못했습니다' })}`;
      }
    }
    check();
    return sec;
  }

  // Plan 4 T9: 메인도로를 rst 링크로 셀지 GPSLog 매칭으로 셀지(cities.main_calc). 고르면 바로 저장, 실패면 되돌린다.
  function mainCalcSection() {
    const sec = el('section', 'dlg-step');
    const msg = msgLine();
    const fieldset = el('div', 'dlg-actions main-calc');
    fieldset.setAttribute('role', 'radiogroup');
    fieldset.setAttribute('aria-label', '메인도로 계산 방식');
    let current = dash.main_calc ?? 'rst';
    const radios = [['rst', 'rst 링크'], ['gps', 'GPSLog 매칭']].map(([mode, label]) => {
      const r = document.createElement('input');
      r.type = 'radio';
      r.name = 'main-calc';
      r.value = mode;
      r.checked = mode === current;
      const lab = el('label', 'imp-check');
      lab.append(r, document.createTextNode(` ${label}`));
      fieldset.append(lab);
      r.addEventListener('change', () => r.checked && save(mode));
      return r;
    });
    sec.append(el('h3', null, '메인도로 계산 방식'), fieldset, msg);

    async function save(mode) {
      msg.textContent = '';
      for (const r of radios) r.disabled = true;
      try {
        await call('city_set_main_calc', { city_id: city.id, mode }, { key: 'city_set_main_calc' });
        current = mode;
        refresh();
      } catch (e) {
        for (const r of radios) r.checked = r.value === current;
        msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', not_found: '도시를 찾을 수 없습니다' });
      } finally {
        for (const r of radios) r.disabled = false;
      }
    }
    return sec;
  }

  function deleteSection() {
    const sec = el('section', 'dlg-step danger');
    const check = document.createElement('input');
    check.type = 'checkbox';
    const checkLab = el('label', 'imp-check');
    checkLab.append(check, document.createTextNode(' Drive 파일까지 같이 지우기'));
    const note = el('p', 'field-note');
    check.addEventListener('change', () => {
      note.textContent = check.checked ? '바운더리·링크 SHP 폴더를 Drive 휴지통으로 옮깁니다(30일 안에 복구 가능)' : '';
    });

    const field = textField('확인하려면 도시 이름을 그대로 입력', 'city-delete-confirm');
    const msg = msgLine();
    const go = button('도시 삭제', run, 'btn danger');
    go.disabled = true;
    field.input.addEventListener('input', () => {
      go.disabled = field.input.value.normalize('NFC') !== city.name;
    });
    const actions = el('div', 'dlg-actions');
    actions.append(go);
    sec.append(
      el('h3', null, '도시 삭제'),
      el('p', 'imp-line', '이 도시의 바운더리·배정·날짜·일일 조사거리가 홈페이지에서 지워집니다. 조사DB·ETC는 남습니다.'),
      checkLab,
      note,
      field.wrap,
      msg,
      actions,
    );

    async function run() {
      msg.textContent = '';
      go.disabled = true;
      const trash = check.checked;
      let res;
      try {
        res = await call('city_delete', { city_id: city.id, confirm_name: field.input.value, trash_drive: trash }, { key: 'city_delete' });
      } catch (e) {
        go.disabled = false;
        msg.textContent = apiErrorText(e, {
          forbidden: '관리자만 할 수 있습니다',
          not_found: '도시를 찾을 수 없습니다',
          bad_request: '도시 이름이 맞지 않습니다',
        });
        return;
      }
      history.replaceState(null, '', location.pathname + location.search); // #city= 버리기
      refresh();
      if (trash && res?.drive_trashed === false) {
        // 도시는 지워졌다 — 이 대화상자의 다른 동작은 더 못 쓰니 안내만 남긴다.
        const text = res.trashed === 0
          ? 'Drive에서 이 도시 폴더를 찾지 못했습니다(이름이 바뀌었을 수 있음)'
          : '도시는 지웠지만 Drive 폴더를 휴지통으로 못 옮겼습니다 — Drive에서 직접 지워 주세요';
        body.replaceChildren(el('p', 'dlg-msg', text));
        return;
      }
      dlg.close();
    }
    return sec;
  }
}
