// KPI·오늘 제출·일일 조사 완료 현황(Plan 4 T9)·일일 조사거리. 바운더리 리스트·지도는 main.js가 더한다(36차 순서). dash = app_dashboard 응답.
import { km, kmPlain, pct, combinedKpi, kpiSplit, mmdd, distLabel, rk4SurveyOf } from '../lib/format.js';
import { kpiRing, statusCounts, statusLengths } from './kpiring.js';
import { dailyChart } from './dailychart.js';
import { surveyorProgress, boundariesAsOf, paceOf } from '../lib/reassign.js';
import { toCsv, csvFileName } from '../lib/plan.js';
import { canView } from '../lib/roles.js';
import { workdays, parseUTCDate, shiftDay } from '../lib/days.js';
import { holidaysOf, holidayNote } from '../lib/holidays.js';
import { EXE_URL } from '../config.js';
import { el, button, lineIcon, notice } from './dom.js';
import { call, callBytes, callBytesRanged, byteRanges, RANGE_OVER, RANGE_BYTES } from '../api.js';
import { controlInfoControl } from './control_info.js';
import { apiErrorText, githubFailReason } from './errors.js';
import { uploaderGate } from './installer.js';
import { saveFile } from './savedir.js';
import { pickablePill, surveyDbControl } from './surveydb.js';
import { downloadMenu } from './download.js';
import { openUploadRename } from './upload_rename.js';

/** 'YYYY-MM-DD' → '11월 3일' (오늘 제출 줄 라벨 — 설계서 verbatim). */
function koreanMD(dateStr) {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(dateStr);
  return `${Number(m[1])}월 ${Number(m[2])}일`;
}

/** 'YYYY-MM-DD' → 'YYYYMMDD' (exe #download= 링크용). */
function compactDate(dateStr) {
  return dateStr.replace(/-/g, '');
}

// Task 20b(도시별 총 조사기간, 사용자 2026-11-03): KPI 블록 안 한 줄. 미설정이면 관리자에게만 '조사기간
// 미설정'(조사자는 고칠 방법이 없으니 알릴 필요가 없다) — 설정돼 있으면 모두에게 범위·남은 일수를 보인다.
function periodLine(dash) {
  const { period_from, period_to, today, me } = dash;
  if (!period_from || !period_to) {
    return me.is_admin ? el('div', 'lab', '조사기간 미설정') : null;
  }
  const range = `${mmdd(period_from)} ~ ${mmdd(period_to)}`;
  let status;
  if (today < period_from) status = `시작 전 · ${workdays(today, period_from, []) - 1}일 뒤 시작`;
  else if (today > period_to) status = '종료됨';
  else status = `남은 ${workdays(today, period_to, [])}일`; // 오늘 포함(workdays는 양 끝 포함)
  return el('div', 'lab', `조사기간 ${range} · ${status}`);
}

// 도시 총 연장(total_m)은 출처가 '메시'·미설정이면 골목길 등급 기준이라 메인 칸을 더해야 하지만, '시트'면 이미 전체 지역 수치라
// 메인 칸을 더하면 중복(R27 §5, combinedKpi). 61차: 진행률 고리 하나 + 완료/총 연장 + 메인도로·RK4·골목길 줄(kpiring.js).
function kpiSection(dash) {
  const mainRows = dash.boundaries.filter((b) => b.kind === 'main');
  const alleyRows = dash.boundaries.filter((b) => b.kind !== 'main');
  const { done_m, total_m } = combinedKpi(alleyRows, mainRows, dash.total_m, dash.total_src);
  // 60차 Amendment 2: 고리 조각 = 총 연장에 들어간 바운더리(시트 총 연장이면 메인 칸은 빠진다 — combinedKpi와 같이)
  const ringRows = dash.total_src === '시트' ? alleyRows : dash.boundaries;
  const section = kpiRing({ done_m, total_m, split: kpiSplit(dash), counts: statusCounts(dash.boundaries), lengths: statusLengths(ringRows), scope: `city:${dash.city_id}`, lines: [periodLine(dash)] });
  // 65차: 총 연장 오른쪽 = 일일 조사 연장 그래프. 막대를 누르면 조사자별 진행 현황 날짜가 그 날로.
  const chart = dailyChart({
    scope: `city:${dash.city_id}`, query: { city_id: dash.city_id }, period: dash, today: dash.today, holidays: holidaysOf(dash),
    total_m, run: dash.last_run, onPick: pickDoneDay,
    // 71차: 관리자 [계획표 올리기] — 누를 때만 받는다(엑셀 읽기 도구도 그때)
    onPlanUpload: dash.me?.is_admin ? () => import('./planupload.js').then((m) => m.openPlanUpload(dash)) : null,
    // 84차: 누적 그래프 골목 막대 = 완료된 골목 바운더리 연장(완료일 기준)
    // 164차: RK4 몫(rk4SurveyOf — KPI와 같은 값)은 메인 막대로
    alleyDone: alleyRows.filter((b) => b.status === '완료' && b.end_date).map((b) => ({ end_date: b.end_date, length_m: b.length_m, rk4_m: rk4SurveyOf(b) })),
    // 89차: 메인 막대 = max(조사DB 실적 누적, 완료된 메인 바운더리 연장 합) — 완료되면 남은 연장이 그날 한 번에
    mainDone: mainRows.filter((b) => b.status === '완료' && b.end_date).map((b) => ({ end_date: b.end_date, length_m: b.length_m })),
  });
  // 86차(사용자: 진행률의 완료·진행중·진행예정 줄을 "계획 대비 누적 그래프 위로"): 상태 줄을 그래프 칸 맨 위로 옮긴다
  chart.prepend(section.querySelector('.status-share'));
  section.querySelector('.kpi-main').append(chart);
  return section;
}

/** 65차: 조사자별 진행 현황의 날짜 입력을 그 날로(사람이 고른 것과 같은 길 — change). */
function pickDoneDay(day) {
  const input = document.getElementById('done-date');
  if (!input || !pickableDay(day, input.max)) return;
  input.value = day;
  input.dispatchEvent(new Event('change'));
}

/** 제출 칸의 이름표 하나. 완료·미완료는 칸(왼쪽·오른쪽)이 말하므로 글자 없이 칩 색만(ok = 초록 칩, 아니면 점선).
 * 94차 계획 없음은 완료 칸에 작은 「계획 없음」, rst 없는 완료 제출은 「rst 없음」 경고. */
function namePill(name, ok, submission = null, noPlan = false) {
  const pill = el('span', `pill ${ok ? 'ok' : 'wait'}${noPlan ? ' no-plan' : ''}`);
  pill.append(document.createTextNode(name));
  if (noPlan) pill.append(el('small', null, '계획 없음'));
  if (submission?.state === '완료' && submission.rst_files === 0) pill.append(el('span', 'rst-warn', 'rst 없음'));
  return pill;
}

/** 12-20 사용자 「영상 완료랑 그냥 완료 구분 · 완료랑 미완료 구분 — 위: 조사, 아래: 영상 조사 / 좌: 완료, 우: 미완료」: 네 칸에 들어갈 이름.
 * 조사 완료 = 제출(완료·없음 — R6) 또는 94차 계획 없음. 156차: 제출 없이 영상조사DB만 올린 사람은 조사 줄에 안 넣는다(영상 칸에만).
 * 영상 완료 = 그날 영상조사DB를 올린 이름 전부(178차 명단 밖 이름도). 영상 미완료 = 도시 설정 「영상 조사」 명단에서 아직 안 올린 사람. */
export function submissionGrid(view) {
  const subs = new Set(view.submissions.map((s) => s.name));
  const noPlan = new Set(view.no_plan ?? []);
  const videoDone = [...new Set(view.video_done ?? [])].sort();
  const vd = new Set(videoDone);
  const surveyDone = [];
  const surveyWait = [];
  for (const name of view.surveyors) {
    if (subs.has(name) || (noPlan.has(name) && !vd.has(name))) surveyDone.push(name);
    else if (!vd.has(name)) surveyWait.push(name);
  }
  const videoWait = (view.members ?? []).filter((m) => m.kind === 'video' && !vd.has(m.name)).map((m) => m.name);
  return { surveyDone, surveyWait, videoDone, videoWait };
}

/** 오늘 아직 안 낸 조사자 — 완료·없음 제출이 없고, 94차: 오늘 계획 없음(dash.no_plan)도, 156차: 영상조사DB를 올린 사람(video_done)도 아닌 사람. */
export function todayMissing(dash) {
  const noPlan = new Set(dash.no_plan ?? []);
  const video = new Set(dash.video_done ?? []);
  return dash.surveyors.filter((name) => {
    const s = dash.submissions.find((x) => x.name === name);
    return !(s && (s.state === '완료' || s.state === '없음')) && !noPlan.has(name) && !video.has(name);
  });
}

/** 관리자 전용 — 그날 활성 조사자 중 아직 안 낸 사람이 있으면 'n명 남음'(94차: 계획 없음 빼고). 96차: 전원 제출 때 나오던
 * 업로더 [내려받기] 링크는 맨 오른쪽 [내려받기](download.js — 조사DB·ETC·공사정보, 날짜 고르기) 하나로 합쳐 뺐다. */
function downloadControl(dash) {
  const wrap = el('span', 'remaining'); // 146차: 클래스로 자리 고정(past-off가 붙어도 CSS가 놓치지 않게)
  if (dash.surveyors.length === 0) return wrap;
  const missing = todayMissing(dash);
  if (missing.length === 0) return wrap;
  if (holidayNote(dash.today, holidaysOf(dash)) == null) wrap.append(el('span', 'lab', `${missing.length}명 남음`)); // 43차: 휴무일엔 안 셈
  return wrap;
}

/** [오늘 조사 없음] — 확인 한 번 뒤 skipToday(). window.confirm 금지(자동화 차단) → 인라인 확인.
 * 48차: 같은 모양으로 관리자 [없음 취소]도(label·question만 다름). */
function skipTodayControl(onSkipToday, who = '', label = '오늘 조사 없음', question = `${who}오늘 조사 없음으로 표시할까요?`) {
  const holder = el('span', 'skip-confirm');

  function idle() {
    holder.replaceChildren(button(label, confirmStep));
  }

  function confirmStep() {
    const yes = button('확인', run, 'btn primary');
    const no = button('취소', idle);
    holder.replaceChildren(el('span', null, question), yes, no);

    async function run() {
      holder.querySelector('.load-error')?.remove();
      yes.disabled = true;
      no.disabled = true;
      try {
        await onSkipToday();
      } catch {
        holder.append(el('span', 'load-error', ' 처리하지 못했습니다. 다시 시도해 주세요.'));
        yes.disabled = false;
        no.disabled = false;
      }
    }
  }

  idle();
  return holder;
}

// ---- 30차: [ETC 내려받기] — 그날 ETC 병합본(러너가 ETC/ETC_병합/{날짜}_ETC/etc.db로 올린 것). dash.etc = etc_merge_status 응답(main.js가 같이 받는다) ----
const ETC_STALE_MS = 60 * 60_000;
// 32차 리뷰 m7: '대기'는 긴 범위(이전 ETC 들여오기)의 뒤 날짜가 이어 실행을 몇 시간 기다릴 수 있다 — 하루 넘게 그대로일 때만 멈춤
// (그 사이 놓친 대기는 18:00 cron이 대기 목록으로 집는다).
const ETC_WAIT_STALE_MS = 24 * 60 * 60_000;
// 리뷰 m5: 이보다 크면 {offset, length} 조각으로 받아 이어 붙인다(Edge 실행 시간 제한) — 34차부터 api.js(통제정보와 같이 쓴다).
export const ETC_CHUNK_OVER = RANGE_OVER;
export const ETC_CHUNK_BYTES = RANGE_BYTES;

/** etc_merge_status → {enabled, text, remerge}. 못 받았으면(옛 서버 등) null = 버튼 없음. 완료면 'N명 병합'(리뷰 m4). 관리자는 실패 이유를
 * 글자로(리뷰 m7), 대기·병합 중이 아니면(또는 1시간 넘게 그대로면 — 러너가 죽음) [ETC 병합]. 멈춤 판단은 대기 = 요청 시각, 병합 중 =
 * 러너가 집은 시각(started_at, 리뷰 m8 — 앞 실행 뒤에 줄 서 있던 실행이 '멈춤'으로 보이지 않게). */
export function etcState(etc, isAdmin, now = Date.now(), seeError = isAdmin) { // 172차 seeError = 열람자도 이유 글
  if (!etc) return null;
  const s = etc.status;
  const busy = s === '대기' || s === '병합 중';
  const since = s === '병합 중' ? (etc.started_at ?? etc.requested_at) : etc.requested_at;
  const stale = busy && !(now - Date.parse(since ?? '') < (s === '대기' ? ETC_WAIT_STALE_MS : ETC_STALE_MS));
  const why = seeError && etc.error ? ` — ${etc.error.length > 60 ? `${etc.error.slice(0, 60)}…` : etc.error}` : '';
  const text = s === '완료' ? (etc.files != null ? `${etc.files}명 병합` : null)
    : s === '병합 중' ? '병합 중'
      : s === '실패' ? (seeError ? `병합 실패${why}` : '병합 실패 — 관리자에게 알려 주세요')
        : s === '없음' ? (etc.past ? '그 날 ETC 없음' : '오늘 ETC 없음')
          : 'ETC 병합 대기 중';
  return { enabled: s === '완료', text, remerge: isAdmin && (!busy || stale) };
}

export const etcChunks = byteRanges;


/** 병합본 받기 — 크면 조각으로(api.js callBytesRanged). */
export function fetchEtc(day, size, get = callBytes) {
  return callBytesRanged('etc_merge_get', { day }, size, get);
}

// 받는 중·요청 중·마지막 결과 — 60초 폴링이 다시 그려도 남게 모듈에 둔다.
let etcRequesting = false;
let etcMsg = null;
let etcDash = null;

function etcRedraw() { // 144차: 지난 날 ETC 칸도 있어 그 날 것만 바꾼다
  document.querySelector(`.etc-dl[data-day="${etcDash?.etc?.day}"]`)?.replaceWith(etcControl(etcDash));
}

function etcControl(dash) {
  etcDash = dash;
  const wrap = el('span', 'etc-dl');
  if (dash.etc?.day) wrap.dataset.day = dash.etc.day;
  const st = etcState(dash.etc, dash.me.is_admin, Date.now(), canView(dash.me));
  if (!st) return wrap;
  const day = dash.etc.day;
  // 96차: [ETC 내려받기]·[공사정보 내려받기]는 맨 오른쪽 [내려받기](download.js)로 합침 — 여기는 오늘 병합 상태 글 + 관리자 [ETC 병합]만(98차 이름 바꿈 — 누르면 그날 조사DB 전부 다시 병합 + 공사정보).
  if (st.text) {
    const hint = el('span', 'lab etc-hint', st.text);
    if (canView(dash.me) && dash.etc.error) hint.title = dash.etc.error; // 60자 넘는 오류 글은 전체를 마우스로도
    wrap.append(hint);
  }
  if (st.remerge) {
    const again = button(etcRequesting ? '요청 중…' : 'ETC 병합', remerge);
    again.disabled = etcRequesting; // 리뷰 m6: 연타하면 Windows 실행이 두 번
    wrap.append(again);
  }
  if (etcMsg) wrap.append(el('span', 'lab', ` ${etcMsg}`)); // 진행 중 안내만(결과·오류는 39차부터 대화상자)
  return wrap;

  async function remerge() {
    if (etcRequesting) return;
    etcRequesting = true;
    etcMsg = null;
    etcRedraw();
    let fail = null;
    try {
      await call('etc_merge_request', { day }, { key: 'etc_merge_request' });
      document.dispatchEvent(new Event(REFRESH_EVENT));
    } catch (err) {
      fail = apiErrorText(err, {
        github_not_configured: 'GitHub 연결 전이라 병합을 요청할 수 없습니다',
        forbidden: '관리자만 할 수 있습니다',
        fallback: '병합을 요청하지 못했습니다 — 다시 시도해 주세요',
      });
    }
    etcRequesting = false;
    etcRedraw();
    if (fail) notice('병합을 요청하지 못했습니다', fail, { error: true });
    else notice('요청했습니다', '병합을 요청했습니다');
  }
}

// 26차: 관리자(조사자 아님)가 고른 조사자 — 60초 폴링으로 다시 그려도 남게 모듈에 둔다('' = 안 고름). 새로고침하면 비운다.
let pickedSurveyor = '';

/** 오늘 제출 버튼을 누구 이름으로 보나 — 조사자 = 본인, 관리자(조사자 아님) = 고른 조사자(명단에 없거나 안 골랐으면 ''),
 * 그 밖 = null(버튼 없음). 26차(사용자 2026-11-06 "admin에서도 기능 다 사용할 수 있게"). */
export function surveyorTarget(dash, picked = pickedSurveyor) {
  if (dash.me.is_surveyor) return dash.me.name;
  if (!dash.me.is_admin) return null;
  return dash.surveyors?.includes(picked) ? picked : '';
}

/** 업로드 버튼 글자 — 버튼이 없는 사람이면 null. 15차(사용자 2026-11-05 "시간 마감되어도 업로드 버튼은 없애지 마"):
 * 마감 시각(deadline)·조사기간(period_*)·날짜는 일부러 안 본다 — 늦게 올려도 서버가 받는다(late).
 * 관리자는 고른 조사자 기준(안 골랐으면 올리기 — exe가 자기 로그인을 따로 받는다). */
export function uploadButtonLabel(dash, name = surveyorTarget(dash)) {
  if (name == null) return null;
  return dash.submissions.some((s) => s.name === name) ? '조사DB 수정' : '조사DB 올리기';
}

/** 관리자의 조사자 고르기(26차) — 고르면 이 칸만 다시 그린다. */
function surveyorPicker(dash, name, onPick) {
  const select = document.createElement('select');
  select.id = 'act-surveyor'; // 대시보드엔 하나뿐(captureFocus가 id로 되돌린다)
  select.setAttribute('aria-label', '대신 처리할 조사자');
  select.append(new Option('조사자 선택', ''), ...dash.surveyors.map((n) => new Option(n, n)));
  select.value = name;
  select.addEventListener('change', () => onPick(select.value));
  return select;
}

// 48차(사용자 2026-11-08 "조사 안함의 사람은 조사DB 업로드 버튼 비활성화"): 그날 '오늘 조사 없음'이면 꺼진 [조사DB 올리기] +
// 이유 — 되돌리려면 [조사DB 수정](exe의 [조사DB 수정] → 다시 올리기). 서버도 수정이 아닌 업로드는 409 marked_none으로 막는다.
export const NONE_UPLOAD_TIP = '오늘 조사 없음으로 제출했습니다 — 바꾸려면 [조사DB 수정]';

// 리뷰 M5: disabled면 포커스가 안 가 이유(aria-description)를 키보드·화면낭독기가 못 읽는다 — aria-disabled + 누르면 아무 일 없음.
function noneUploadButton() {
  const b = button('조사DB 올리기', () => {});
  b.className = 'btn upload-off';
  b.setAttribute('aria-disabled', 'true');
  b.title = NONE_UPLOAD_TIP;
  b.setAttribute('aria-description', NONE_UPLOAD_TIP);
  return b;
}

// 오늘 제출(완료·없음)이 있으면 [조사DB 올리기]·[오늘 조사 없음]은 숨기고 상태 + [조사DB 수정]만(사용자 요청 2026-11-04).
// 수정 자체는 exe 화면이 한다(그 화면도 완료/없음이면 [조사DB 수정]만 보인다). 26차: 관리자는 앞에 조사자 고르기 —
// 안 고르면 [오늘 조사 없음]은 꺼지고 "조사자를 고르세요", 고르면 그 조사자 대신(skip_today_for).
function surveyorActions(dash, handlers) {
  const name = surveyorTarget(dash);
  const proxy = !dash.me.is_surveyor;
  const submission = dash.submissions.find((s) => s.name === name);
  const done = submission != null;
  const upload = el('a', done ? 'btn' : 'btn primary', uploadButtonLabel(dash, name));
  upload.href = EXE_URL;
  upload.target = '_blank';
  upload.rel = 'noopener';
  // 97차(사용자 "도시 탭마다 도시를 달아놓으면 되잖아"): 누르면 이 도시로 올린다고 서버에 적는다 — 업로드 마칠 때 이 도시의
  // _link.dat(도시 만들 때 올린 것)으로 계산 도로망을 정한다. exe 열기(uploaderGate)는 기다리지 않는다(팝업 차단 방지).
  upload.addEventListener('click', () => {
    if (dash.city_id == null || name === '') return;
    call('upload_city', { city_id: dash.city_id, ...(proxy ? { name } : {}) })
      .catch((e) => notice('도시를 적지 못했습니다', `${apiErrorText(e, { fallback: '잠시 뒤 다시 눌러 주세요' })} — 이대로 올리면 계산에서 빠질 수 있습니다`, { error: true }));
  });

  const row = el('div', 'survey-upload');
  const col = el('div');
  if (proxy) {
    row.append(surveyorPicker(dash, name, (picked) => {
      pickedSurveyor = picked;
      const next = surveyorActions(dash, handlers);
      col.replaceWith(next);
      next.querySelector('#act-surveyor')?.focus();
    }));
  }
  if (done) row.append(el('span', 'lab', submission.state === '완료' ? '오늘 업로드 완료' : '오늘 조사 없음'));
  if (submission?.state === '없음') row.append(noneUploadButton()); // 48차: 오늘 조사 없음이면 올리기는 꺼 둔다(바꾸기는 [조사DB 수정])
  row.append(upload);
  // 48차 리뷰 I3: 관리자 대신 처리 — 고른 조사자가 오늘 '없음'이면 [없음 취소](확인 한 번)
  if (proxy && submission?.state === '없음' && handlers.onUnskipFor) {
    row.append(skipTodayControl(() => handlers.onUnskipFor(name), '', '없음 취소', `${name} — 오늘 조사 없음을 취소할까요?`));
  }
  if (!done && name === '') {
    const off = button('오늘 조사 없음', () => {});
    off.disabled = true;
    row.append(off, el('span', 'lab skip-hint', '조사자를 고르세요'));
  } else if (!done) {
    row.append(skipTodayControl(() => handlers.onSkipToday(proxy ? name : undefined), proxy ? `${name} — ` : ''));
  }
  row.append(surveyDbControl(dash), etcControl(dash)); // 30차: [오늘 조사 없음](또는 제출 상태) 오른쪽 · 69차: [조사DB 내려받기]는 ETC 왼쪽

  // 9차: 누르면 exe에 먼저 ping — 안 답하면 이 밑에 설치 안내 패널(installer.js). 옛 안내 줄은 그대로 둔다.
  col.append(row);
  if (proxy) col.append(el('div', 'upload-hint', '업로더에서 그 조사자 이름으로 로그인하세요'));
  col.append(el('div', 'upload-hint', '안 열리면 바탕화면의 KSA 업로더를 실행하세요'), uploaderGate(upload));
  return col;
}

/** 102차: 제출 줄이 보여 주는 날의 dash — today = 그 날, 제출·명단 = 그 날 것(지난 날은 그 날 낸 사람도 — Codex 101).
 *  조사DB 고르기(배지)·[내려받기]가 이 날 기준으로 돈다(고른 사람은 날마다 따로 저장). */
export function dayView(dash, sub, day) {
  if (day === dash.today) return dash;
  // 12-17: 새 서버는 그 도시 그 날 사람(surveyors)·제출·영상을 도시별로 준다(city_day). 옛 서버면 예전처럼 합친다.
  const surveyors = Array.isArray(sub.surveyors) ? sub.surveyors : [...new Set([...dash.surveyors, ...sub.submissions.map((s) => s.name)])].sort();
  return { ...dash, today: day, submissions: sub.submissions, no_plan: sub.no_plan ?? [], surveyors, video_done: sub.video_done ?? [] };
}

/** 101차: 제출 줄 — 12-20 네 칸(submissionGrid). 102차: 지난 날도 고르기 배지(69차). view = dayView. */
function submissionBoard(view) {
  const g = submissionGrid(view);
  const byName = new Map(view.submissions.map((s) => [s.name, s]));
  const noPlan = new Set(view.no_plan ?? []);
  // 69차: [조사DB 내려받기]가 보이는 사람(= ETC가 보이는 사람)에겐 조사 줄 배지가 고르기 버튼
  const pickable = surveyorTarget(view) != null;
  const survey = (name, ok) => {
    const pill = namePill(name, ok, byName.get(name), ok && !byName.has(name) && noPlan.has(name));
    return pickable ? pickablePill(view, name, pill) : pill;
  };
  const video = (name, ok) => namePill(name, ok);
  const cell = (label, names, make, ok) => {
    const c = el('div', `sub-cell ${ok ? 'done' : 'wait'}`);
    c.setAttribute('role', 'group');
    c.setAttribute('aria-label', label);
    c.append(...(names.length ? names.map((n) => make(n, ok)) : [el('span', 'sub-empty', '–')]));
    return c;
  };
  const board = el('div', 'sub-board');
  board.append(el('span', 'sub-corner'), el('span', 'sub-head done', '완료'), el('span', 'sub-head wait', '미완료'),
    el('span', 'sub-row', '조사'), cell('조사 완료', g.surveyDone, survey, true), cell('조사 미완료', g.surveyWait, survey, false),
    el('span', 'sub-row', '영상 조사'), cell('영상 조사 완료', g.videoDone, video, true), cell('영상 조사 미완료', g.videoWait, video, false));
  return board;
}

/** 12-17: 제출 줄이 처음 보여 줄 날 — 진행률 100.0%인 도시는 마지막으로 조사한 날(daily 가장 늦은 날), 아니면 오늘.
 * 12-20 사용자 「100%라도 db 올라오면 새로운 날짜 보여줘」: 그 뒤 DB가 올라온 날(서버 last_upload — 영상조사DB만 올린 날도)과
 * 오늘 제출 줄에 올라온 것(완료 제출·영상 완료)도 센다. */
export function stopDay(dash) {
  const { done_m, total_m } = combinedKpi(dash.boundaries.filter((b) => b.kind !== 'main'), dash.boundaries.filter((b) => b.kind === 'main'), dash.total_m, dash.total_src);
  if (pct(done_m, total_m) !== '100.0%') return dash.today;
  if ((dash.video_done ?? []).length || (dash.submissions ?? []).some((s) => s.state === '완료')) return dash.today;
  const last = [...(dash.daily ?? []).map((d) => d.day), dash.last_upload ?? ''].reduce((m, d) => (d > m ? d : m), '');
  return last && last < dash.today ? last : dash.today;
}

// 101차(사용자 「오늘 제출을 날짜 변경해서 이전 현황도 볼 수 있게」): 제목 옆 ◀ 날짜 ▶. 지난 날은 배지만(올리기·내려받기 줄은 오늘만).
// 날짜 입력은 한 번만 만든다(doneSection 리뷰 I3와 같은 이유 — 키보드로 치는 중 change마다 다시 만들면 입력이 사라진다).
function todaySection(dash, handlers) {
  const section = el('section', 'today');
  const lab = el('span', 'lab');
  const input = document.createElement('input');
  input.type = 'date';
  input.id = 'sub-date';
  input.min = FIRST_DAY;
  // 12-17 「100%인 도시는 마지막 날짜에 멈춰있게」: 처음 보이는 날(home) = stopDay. 12-20: 끝(top)은 늘 오늘 — ▶로 그 뒤 날도 넘겨 본다.
  const top = dash.today;
  const home = stopDay(dash);
  input.max = top;
  input.setAttribute('aria-label', '제출 날짜 고르기');
  const cur = () => (subDay && subDay <= top ? subDay : home);
  const pick = (d) => {
    subDay = !d || d === home ? null : d > top ? top : d;
    input.value = cur();
    paint();
  };
  input.addEventListener('change', () => {
    if (input.value && !pickableDay(input.value, top)) return; // 아직 치는 중
    subDay = !input.value || input.value === home ? null : input.value;
    paint();
  });
  const prev = button('이전 날', () => pick(shiftDay(cur(), -1)), 'btn sm');
  prev.prepend(chevron('M10 4 6 8l4 4'));
  const next = button('다음 날', () => pick(shiftDay(cur(), 1)), 'btn sm');
  next.append(chevron('M6 4l4 4-4 4'));
  const nav = el('span', 'done-nav sub-nav');
  nav.append(prev, input, next);
  // 103차(사용자 「내려받기 버튼을 조사 DB 내려받기로 바꾸고 다음날 버튼 옆으로 옮겨서 크기 맞춰줘」): [다음 날] 바로 옆, 같은 작은 버튼.
  const canGet = surveyorTarget(dash) != null;
  // 136차(사용자 「etc 내려 받기가 관리자한테만 보여졌으면 전체 다 보여지게」): 내려받기(조사DB·ETC·공사정보)는 누구나 — 서버도 활성 사용자면 준다.
  nav.append(downloadMenu(dash));
  // 104차: 관리자 [이름 바꾸기] — 보고 있는 날(지난 날 포함)의 업로드를 다른 조사자 이름으로
  let shown = dash;
  if (dash.me.is_admin) nav.append(button('이름 바꾸기', () => shown && openUploadRename(shown), 'btn sm upload-rename-open'));
  const pills = el('div', 'sub-pills'); // 102차(사용자 「조사자들 리스트는 아래 칸으로 내려주고」): 제목·날짜 밑 한 줄

  const actions = el('div', 'today-actions');
  // 43차: 휴무일이면 마감 대신 휴무 안내(+ 지정 휴무일 메모). 업로드는 그대로 된다.
  const off = holidayNote(dash.today, holidaysOf(dash));
  if (off != null) actions.append(el('span', 'deadline holiday-today', off ? `오늘은 휴무일입니다 · ${off}` : '오늘은 휴무일입니다'));
  else if (dash.deadline) actions.append(el('span', 'deadline', `마감 ${dash.deadline}`));
  // 오늘 기준으로만 도는 것(올리기·관리자 받기) — 지난 날 보기에선 흐리게·못 누름
  const todayOnly = [canView(dash.me) && downloadControl(dash), canGet && surveyorActions(dash, handlers)].filter(Boolean); // 171차: 'n명 남음'은 열람자도
  actions.append(...todayOnly);
  actions.append(controlInfoControl(dash)); // 34차: [통제정보 내려받기] — 누구나(조사자·관리자), 업로드 줄 아래 한 줄
  section.append(lab, nav, pills, actions);
  // 102차: 지난 날은 [조사 DB 내려받기]가 그 날 기준. 141차(사용자 11-26 「이전 날 눌러서 가니까 밑에 칸이 너무 크게 없어져 … 그냥 밑에 다
  // 유지해주고 버튼만 비활성화」): 줄은 그대로 두고 오늘 것(올리기·관리자 받기)만 inert(흐리게·못 누름). 통제정보는 날과 무관해 그대로.
  // 144차(사용자 「다른 날에도 ETC 병합은 되게」 → 「새로 만들지 말고 기존 버튼 그냥 계속 활성화」): 오늘 줄의 ETC 칸(상태 글 + 관리자
  // [ETC 병합])은 잠그지 않고, 보고 있는 날 기준으로 바꿔 그린다 — 누르면 그 날로 병합 요청(서버는 오늘 이하 받음).
  const lockToday = (past) => {
    for (const node of todayOnly) {
      const row = node.querySelector('.survey-upload');
      const parts = row ? [...row.children, ...node.querySelectorAll('.upload-hint')].filter((n) => !n.classList.contains('etc-dl')) : [node];
      for (const part of parts) {
        part.inert = past;
        part.classList.toggle('past-off', past);
      }
    }
  };
  let etcSeq = 0; // 늦게 온 앞 날짜 상태는 버린다
  const showEtc = (view) => {
    const my = ++etcSeq;
    const slot = () => actions.querySelector('.survey-upload .etc-dl');
    if (view === dash) return slot()?.replaceWith(etcControl(dash));
    call('etc_merge_status', { day: view.today }).then((etc) => {
      if (my === etcSeq) slot()?.replaceWith(etcControl({ ...view, etc: { ...etc, day: view.today, past: true } }));
    }, () => {});
  };
  const showDay = (view) => {
    shown = view;
    lockToday(view !== dash);
    showEtc(view);
    nav.querySelector('.dl-menu')?.replaceWith(downloadMenu(view));
  };

  let seq = 0; // 늦게 온 앞 날짜 응답은 버린다
  function paint() {
    const day = cur();
    const isToday = day === dash.today;
    const my = ++seq;
    lab.textContent = isToday ? `오늘 제출 (${koreanMD(day)})` : `제출 (${koreanMD(day)})`;
    if (document.activeElement !== input) input.value = day;
    prev.disabled = day <= FIRST_DAY;
    next.disabled = day >= top;
    if (isToday) {
      showDay(dash);
      return pills.replaceChildren(submissionBoard(dash));
    }
    lockToday(true); // 141차: 줄은 그대로(숨기지 않음) — 그 날을 받는 동안 오늘 것만 잠금
    shown = null; // 그 날 제출을 받기 전엔 [이름 바꾸기]가 앞 날짜로 바꾸지 않게
    const dl = nav.querySelector('.dl-menu'); // 그 날 제출을 받기 전엔 [조사 DB 내려받기]도 숨김(오늘 고른 사람으로 받지 않게)
    if (dl) dl.hidden = true;
    pills.replaceChildren(el('span', 'lab', '불러오는 중'));
    call('submissions_for', { day, city_id: dash.city_id }, { key: `submissions_for:${dash.city_id}:${day}` }).then((res) => {
      if (my !== seq || !pills.isConnected) return;
      const view = dayView(dash, res, day);
      showDay(view);
      pills.replaceChildren(submissionBoard(view));
    }, (e) => {
      if (my !== seq || !pills.isConnected) return;
      const line = el('span', 'load-error', `${apiErrorText(e, { bad_request: '이 날짜는 볼 수 없습니다' })} `);
      line.append(button('다시 시도', paint, 'btn sm'));
      pills.replaceChildren(line);
    });
  }
  input.value = cur();
  paint();
  return section;
}

/** 일일 조사거리 표의 열(이름)·행(날짜, 최근 먼저)·값(km) — 표와 CSV가 같이 쓴다. */
export function dailyGrid(dash) {
  const names = Array.from(new Set([...dash.surveyors, ...dash.daily.map((d) => d.name)])).sort();
  const days = Array.from(new Set(dash.daily.map((d) => d.day))).sort().reverse();
  const value = new Map(dash.daily.map((d) => [`${d.day}|${d.name}`, d.km]));
  return { names, days, at: (day, name) => value.get(`${day}|${name}`) ?? null };
}

/** 61차 [CSV 내려받기]: 표 그대로(날짜 × 조사자 km + 합계), km는 소수 2자리 숫자(쉼표 없음, 빈 칸 = 기록 없음). 날짜는 YYYY-MM-DD. */
export function dailyCsv(dash) {
  const { names, days, at } = dailyGrid(dash);
  const rows = [['날짜', ...names, '합계']];
  for (const day of days) {
    const vals = names.map((n) => at(day, n));
    rows.push([day, ...vals.map((v) => kmPlain(v == null ? null : v * 1000)), kmPlain(vals.reduce((t, v) => t + (v ?? 0), 0) * 1000)]);
  }
  return toCsv(rows);
}

/** 132차 [계산하기](관리자): 조사자별 일일 평균 = 합계 ÷ 기록이 0보다 큰 날 수, 전체 = 모두의 합 ÷ 모두의 그런 날 수(1인 1일). km. */
// 133차: 현장 조사자(바운더리 assignee_field — surveyorProgress와 같은 기준)·일반 조사자 묶음마다 평균도.
export function dailyAverages(dash) {
  const { names, days, at } = dailyGrid(dash);
  const fieldNames = new Set((dash.boundaries ?? []).filter((b) => b.assignee_field).map((b) => b.assignee));
  const rows = names.map((name) => {
    const vals = days.map((d) => at(d, name)).filter((v) => v > 0);
    const s = vals.reduce((t, v) => t + v, 0);
    return { name, field: fieldNames.has(name), days: vals.length, km: s, avg: vals.length ? s / vals.length : null };
  });
  const total = (list) => {
    const n = list.reduce((t, r) => t + r.days, 0);
    const s = list.reduce((t, r) => t + r.km, 0);
    return { days: n, km: s, avg: n ? s / n : null };
  };
  const pick = (f) => rows.filter((r) => r.field === f);
  return { rows, ...total(rows), field: { rows: pick(true), ...total(pick(true)) }, normal: { rows: pick(false), ...total(pick(false)) } };
}

function averagesTables(a) {
  const out = [];
  for (const [title, g] of [['일반 조사자', a.normal], ['현장 조사자', a.field]]) {
    if (!g.rows.length) continue;
    out.push(el('h3', 'people-field-title', title), averagesTable(g, `${title} 평균`));
  }
  const all = el('p', 'avg-all', `전체 평균: ${a.avg == null ? '–' : km(a.avg * 1000)} (${a.days}일, 합계 ${km(a.km * 1000)})`);
  out.push(all);
  return out;
}

function averagesTable(a, totalLabel) {
  const table = el('table', 'avg-table');
  const head = el('tr');
  for (const t of ['조사자', '일한 날', '합계', '일일 평균']) head.append(el('th', null, t));
  const thead = el('thead');
  thead.append(head);
  const tbody = el('tbody');
  const line = (name, r, cls) => {
    const tr = el('tr', cls);
    tr.append(el('td', null, name), el('td', null, `${r.days}일`), el('td', null, km(r.km * 1000)),
      el('td', null, r.avg == null ? '–' : km(r.avg * 1000)));
    tbody.append(tr);
  };
  for (const r of a.rows) line(r.name, r, null);
  line(totalLabel, a, 'avg-total');
  table.append(thead, tbody);
  const scroll = el('div', 'scroll');
  scroll.append(table);
  return scroll;
}

function dailySection(dash) {
  const { names, days, at } = dailyGrid(dash);

  const head = el('div', 'card-head');
  const city = dash.cities?.find((c) => c.id === dash.city_id)?.name;
  const csv = button('CSV 내려받기', async () => {
    try {
      await saveFile(null, csvFileName(city, '일일조사거리', dash.today), dailyCsv(dash), 'text/csv;charset=utf-8');
    } catch {
      notice('파일을 만들지 못했습니다', '다시 시도해 주세요', { error: true });
    }
  }, 'btn sm daily-csv');
  csv.disabled = !days.length;
  head.append(el('h2', null, '일일 조사거리'), csv);
  if (canView(dash.me)) { // 132차: 관리자만 → 171차 열람자도(보기)
    const calc = button('계산하기', () => notice('일일 조사거리 평균', [...averagesTables(dailyAverages(dash)),
      el('p', 'dlg-text', '일일 평균 = 합계 ÷ 기록이 0보다 큰 날 수. 묶음·전체 평균 = 그 조사자들 합계 ÷ 그 조사자들 일한 날 수.')]), 'btn sm daily-avg');
    calc.disabled = !days.length;
    csv.after(calc);
  }

  const table = document.createElement('table');
  const headRow = document.createElement('tr');
  headRow.append(el('th', null, '날짜'), ...names.map((n) => el('th', null, n)), el('th', null, '합계'));
  const thead = document.createElement('thead');
  thead.append(headRow);

  const tbody = document.createElement('tbody');
  for (const day of days) {
    const row = document.createElement('tr');
    row.append(el('td', null, offLabel(dash, day, mmdd(day)))); // 43차: 휴무일은 날짜 칸에 '휴무'
    let total = 0;
    for (const name of names) {
      const v = at(day, name);
      if (v != null) total += v;
      row.append(el('td', v == null ? 'na' : null, km(v != null ? v * 1000 : null)));
    }
    row.append(el('td', null, km(total * 1000)));
    tbody.append(row);
  }
  table.append(thead, tbody);

  const scroll = el('div', 'scroll');
  scroll.append(table);

  const section = el('section', 'card daily');
  section.append(head);
  section.append(scroll);
  return section;
}

/** 43차: 날짜 글자 — 그날이 휴무일이면 뒤에 ' 휴무'(표 머리·날짜 칸에만, 줄마다 작은 글 없이). */
export function offLabel(dash, day, text) {
  return holidayNote(day, holidaysOf(dash)) != null ? `${text} 휴무` : text;
}

// ---- Plan 4 T9: 일일 조사 완료 현황(사용자 요청 2026-11-05 — '오늘 제출' 칸 바로 위) ----

/** 'YYYY-MM-DD' → 'M/D'(앞 0 없이). */
function md(dateStr) {
  const [, m, d] = dateStr.split('-');
  return `${Number(m)}/${Number(d)}`;
}

/**
 * 그날 계산 결과(daily_done) + 주행(daily km). computed = 그날 daily_done 줄이 있거나, 마지막 run이 그날 성공이거나,
 * 매일 계산이 한 번도 없던 도시(last_run 없음 — Plan 3 기록뿐)에서 그날 ≤ last_processed_day. run이 생긴 뒤에는
 * last_processed_day만으로 계산됨이라 하지 않는다(한 번도 계산 안 한 지난 날이 '완료 0'으로 보이지 않게, 최종 리뷰 M5).
 * 주행만 있는 이름(시트 daily_km 등)도 완료 0으로 줄에 넣는다(리뷰 M6). 계산 전이면 rows는 빈 배열.
 * computedOverride = 서버가 따로 판정한 값(14일 밖 지난 날 — daily_done_for의 computed).
 */
export function doneSummary(dash, day, computedOverride) {
  const done = dash.daily_done.filter((d) => d.day === day);
  const computed = computedOverride ?? (done.length > 0 || (dash.last_run?.day === day && dash.last_run.status === 'ok')
    || (!dash.last_run && dash.last_processed_day != null && day <= dash.last_processed_day));
  const total = { done_boundaries: 0, done_m: 0, drive_m: 0 };
  if (!computed) return { computed, rows: [], total };
  const drive = new Map(dash.daily.filter((d) => d.day === day).map((d) => [d.name, d.km * 1000]));
  // 37차: split = 메인도로·RK4·골목길(m). 37차 전 줄은 null = 구분 없음(합계 done_m만)
  const split = (d) => (d.main_m == null ? null : { main_m: d.main_m, rk4_m: d.rk4_m ?? 0, alley_m: d.alley_m ?? 0 });
  const rows = done.map((d) => ({ name: d.name, done_boundaries: d.done_boundaries, done_m: d.done_m, drive_m: drive.get(d.name) ?? null, split: split(d) }));
  const seen = new Set(rows.map((r) => r.name));
  const zero = { main_m: 0, rk4_m: 0, alley_m: 0 };
  for (const [name, drive_m] of drive) if (!seen.has(name)) rows.push({ name, done_boundaries: 0, done_m: 0, drive_m, split: { ...zero } });
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); // 서버와 같은 순서(collate "C" ≈ 코드 포인트)
  total.split = rows.length ? { ...zero } : null;
  for (const r of rows) {
    total.done_boundaries += r.done_boundaries;
    total.done_m += r.done_m;
    total.drive_m += r.drive_m ?? 0;
    if (!r.split) total.split = null;
    else if (total.split) for (const k in zero) total.split[k] += r.split[k];
  }
  return { computed, rows, total };
}

const RIYADH_STAMP = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Riyadh', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** timestamptz → 리야드 'M/D HH:MM'. */
function riyadhStamp(iso) {
  const p = Object.fromEntries(RIYADH_STAMP.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${Number(p.month)}/${Number(p.day)} ${p.hour}:${p.minute}`;
}

const RUN_ERROR_TEXT = { dispatch_failed: '계산 요청을 보내지 못했습니다' };

/** app_dashboard.last_run → 마지막 계산 줄(경고 목록은 [보기]로 따로). 오류·경고는 관리자 응답에만 있다. */
export function lastRunLine(run) {
  if (!run) return null;
  const warnings = run.warnings ?? [];
  const label = `마지막 계산(${md(run.day)}분):`; // 리뷰 M5: 어느 날을 계산했는지 늘 보이게
  if (runBusy(run)) return { text: `${label} 계산 중…`, failed: false, warnings: [] };
  const head = `${label} ${riyadhStamp(run.finished_at)}`;
  if (run.status === 'failed') {
    const why = run.error ? ` — ${RUN_ERROR_TEXT[run.error] ?? run.error}` : '';
    return { text: `${head} · 실패${why}`, failed: true, warnings };
  }
  // 43차 리뷰 C1: 러너가 rst 보관 창 밖의 날을 일부러 안 계산함(그날 기록 그대로) — 실패가 아니다
  if (run.status === 'skipped') return { text: `${head} · 계산 안 함${run.error ? ` — ${run.error}` : ''}`, failed: false, warnings };
  return { text: `${head} · 성공${warnings.length ? ` · 경고 ${warnings.length}개` : ''}`, failed: false, warnings };
}

export const runBusy = (run) => run.status === 'queued' || run.status === 'running' || !run.finished_at;
const STALE_MS = 30 * 60_000;
export const STALE_RUN_TEXT = '계산이 30분 넘게 시작되지 않았습니다 — 다시 요청할 수 있습니다';

/** 대기·진행 중인데 요청한 지 30분이 넘은 run(Actions가 안 집음 등) — [다시 계산]을 다시 켠다. requested_at이 없으면(옛 응답)
 * 멈춘 것으로 본다(버튼이 영영 꺼지지 않게). */
export function runStale(run, now = Date.now()) {
  if (!run || !runBusy(run)) return false;
  const at = Date.parse(run.requested_at ?? '');
  return !(now - at < STALE_MS);
}

/** [다시 계산]을 막는 이유(서버 app_compute_request와 같은 창: 오늘−6 ~ 오늘). 계산이 이미 대기·진행 중이어도 막는다
 * (리뷰 M3 — compute_run_start는 중복을 안 거른다) — 단 요청 뒤 30분까지만. 되면 null. */
export function recomputeBlock(day, today, lastRun = null, now = Date.now()) {
  if (lastRun && runBusy(lastRun) && !runStale(lastRun, now)) return '계산 중…';
  if (!day) return '날짜를 골라 주세요';
  if (day > today) return '오늘보다 뒤 날짜는 계산할 수 없습니다';
  if ((parseUTCDate(today) - parseUTCDate(day)) / 86_400_000 > 6) return 'rst는 7일만 보관해 다시 계산할 수 없습니다';
  return null;
}

/** day·today를 주면 bad_request를 나눈다: 7일 보관이 지난 날만 rst 문구, 아니면(미래 날짜·날짜 넘김 등) 일반 문구(최종 리뷰 M8). */
export function computeErrorText(e, day = null, today = null) {
  const old = day && today && (parseUTCDate(today) - parseUTCDate(day)) / 86_400_000 > 6;
  return apiErrorText(e, {
    github_not_configured: 'GitHub 연결 전이라 계산을 요청할 수 없습니다',
    bad_request: old ? 'rst는 7일만 보관해 다시 계산할 수 없습니다' : '이 날짜는 계산을 요청할 수 없습니다 — 새로고침 뒤 다시 시도해 주세요',
    forbidden: '관리자만 할 수 있습니다',
    dispatch_failed: '계산 요청을 보내지 못했습니다 — 다시 시도해 주세요',
  }) + (e?.code === 'dispatch_failed' ? githubFailReason(e) : '');
}

// 고른 날짜는 60초 폴링으로 다시 그려도 남게 모듈에 둔다(null = 오늘). 새로고침하면 오늘로.
let doneDay = null;
// 14일 밖 지난 날(daily_done_for 응답) — `${city}|${day}` → 응답. 그 날들은 다시 계산할 수 없어(rst 7일 보관) 바뀌지 않는다.
// ponytail: 페이지를 새로 열 때까지 비우지 않는다 — 지난 날 기록을 손으로 고치는 경로가 생기면 REFRESH_EVENT에 비우기.
const pastDays = new Map();
// 101차: 오늘 제출 줄에서 고른 날(null = 오늘) — 60초 폴링으로 다시 그려도 남게.
let subDay = null;
// 서비스 시작일 — 날짜 입력 min. 연도를 한 자리씩 칠 때 오는 0202-… 같은 값으로 요청이 나가지 않게(리뷰 M4).
export const FIRST_DAY = '2026-08-01';

/** 고를 수 있는 완전한 날짜인지: 'YYYY-MM-DD' 모양 · 실제 달력 날짜 · 서비스 시작일 ~ 오늘. */
export function pickableDay(value, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < FIRST_DAY || value > today) return false;
  return new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

/** 'YYYY-MM-DD'가 대시보드가 준 14일(오늘−13 ~ 오늘) 안인지. */
export function inDashWindow(day, today) {
  return day >= shiftDay(today, -13) && day <= today;
}

const UPLOAD_ERRORS = {
  sheet_api_disabled: '구글 시트 API가 꺼져 있습니다',
  sheet_forbidden: '구글 시트 권한이 없습니다 — 시트를 회사 Gmail 계정과 공유했는지 확인',
  sheet_not_found: '시트를 찾지 못했습니다',
  sheet_tab_not_found: '시트에 그 탭이 없습니다 — 탭을 다시 골라 주세요',
  too_large: '시트 탭이 너무 큽니다',
  forbidden: '관리자만 할 수 있습니다',
  not_found: '도시를 찾을 수 없습니다',
  fallback: '시트에 쓰지 못했습니다 — 다시 시도해 주세요',
};

/** sheet_upload(apply) 응답 또는 오류 → 카드 밑 한 줄. */
export function exportLine(res, err) {
  if (err) return { error: true, text: apiErrorText(err, UPLOAD_ERRORS) };
  return { error: false, text: `시트 '${res.tab}'에 ${res.cells}칸 덮어썼습니다`, url: res.url };
}

/** 173차: 구글 시트 주소 → { sheet_id, gid? }(모양이 아니면 null). */
export function parseSheetUrl(s) {
  const id = /\/spreadsheets\/d\/([A-Za-z0-9_-]{20,100})/.exec(s ?? '')?.[1];
  if (!id) return null;
  const gid = /[#?&]gid=(\d+)/.exec(s)?.[1];
  return gid === undefined ? { sheet_id: id } : { sheet_id: id, gid: Number(gid) };
}

/** sheet_upload 미리 보기 → 한 줄. */
export function uploadPreviewText(p) {
  if (!p.cells) return `시트 '${p.tab}': 바뀌는 칸이 없습니다`;
  return `시트 '${p.tab}': 바뀌는 칸 ${p.cells}개 (바운더리 ${p.boundary_rows}행 · 일일 ${p.daily_cells}칸 · 새 행 ${p.new_rows} · 새 이름 열 ${p.new_cols})`;
}

/** 한 줄 글 — 37차: 조사 연장은 메인도로·RK4·골목길로(RK4는 둘 어디에도 안 들어감), 옛 날(구분 없음)은 합계만. */
export function doneLineText(name, r, todayWord) {
  const s = r.split;
  const survey = s
    ? `메인도로 ${distLabel(s.main_m)} · RK4 ${distLabel(s.rk4_m)} · 골목길 ${distLabel(s.alley_m)}`
    : `${todayWord}조사 ${distLabel(r.done_m)} (구분 없음)`;
  return `${name} · ${todayWord}완료 바운더리 ${r.done_boundaries}개 · ${survey} · 주행 ${distLabel(r.drive_m)}`;
}

function doneLine(name, r, todayWord) {
  return el('div', 'done-line', doneLineText(name, r, todayWord));
}

function runLineEl(dash) {
  const line = lastRunLine(dash.last_run);
  if (!line) return null;
  const wrap = el('div', `run-line${line.failed ? ' err' : ''}`, line.text);
  if (line.warnings.length) {
    const det = el('details', 'run-warn');
    det.append(el('summary', null, '보기'));
    const ul = el('ul');
    for (const w of line.warnings) ul.append(el('li', null, String(w)));
    det.append(ul);
    wrap.append(det);
  }
  return wrap;
}

// 리뷰 I3: <input type=date>는 한 번만 만든다 — 날짜를 한 자리씩 칠 때마다 change가 오는데(연도 '2' → 0002-…), 입력을
// 다시 만들면 커서가 첫 칸으로 가 다음 숫자가 엉뚱한 칸에 들어간다. change엔 제목·버튼·본문만 paint()로 바꾼다.
const chevron = lineIcon; // 38차: dom.js로 옮김(현황 표 ↺와 같은 선 아이콘)

/** 61차: 그날 일일 조사 연장 합(m) = 조사자마다 메인도로 + RK4 + 골목길(37차 전 '구분 없음' 줄은 done_m). */
export function dailyTotalM(summary) {
  return summary.rows.reduce((t, r) => t + (r.split ? r.split.main_m + r.split.rk4_m + r.split.alley_m : r.done_m), 0);
}

let detailOpen = false; // [날짜별 자세히] 펼침 — 60초 폴링으로 다시 그려도 남게

/** 61차: 조사자 줄 표 — 조사자 · 배분 바운더리 · 배분 연장 · 완료 연장 · RK4 조사 연장 · 진행률(가는 막대). 미배정은 막대 없이 맨 끝.
 * 131차(사용자 「표를 하나 더 만들어서 현장 조사자들을 거기로 빼주고 거기에만 일일 평균 연장」): 현장 조사자(assignee_field)는 아래 따로 —
 * 그 표에만 일일 평균 완료(완료 연장 ÷ 일한 날 수, paceOf — 지난 날 보기는 그 날까지). 노드 목록을 돌려준다(tableBox.replaceChildren(...)). */
function peopleTable(dash) {
  const { rows, unassigned } = surveyorProgress(dash);
  if (!rows.length && !unassigned.count) return [el('div', 'lab people-empty', '배분된 바운더리가 없습니다')];
  const field = rows.filter((r) => r.field);
  const out = [peopleRows(dash, rows.filter((r) => !r.field), unassigned, false)];
  if (field.length) out.push(el('h3', 'people-field-title', '현장 조사자'), peopleRows(dash, field, { count: 0 }, true));
  return out;
}

function peopleRows(dash, rows, unassigned, withPace) {
  const table = el('table', 'people-table');
  const head = el('tr');
  const cols = ['조사자', '배분 바운더리', '배분 연장', '완료 연장', ...(withPace ? ['일일 평균 완료'] : []), 'RK4 조사 연장', '진행률'];
  for (const t of cols) head.append(el('th', null, t));
  const thead = el('thead');
  thead.append(head);
  const tbody = el('tbody');
  for (const r of rows) {
    const tr = el('tr');
    tr.dataset.name = r.name;
    const who = el('td', 'people-name', r.name);
    const cell = el('td', 'people-pct');
    if (r.pct != null) {
      const line = el('i', 'people-bar');
      line.setAttribute('aria-hidden', 'true');
      const fill = el('i');
      fill.style.width = `${r.pct}%`;
      line.append(fill);
      cell.append(el('span', 'people-pct-v', pct(r.done_m, r.total_m)), line);
    } else cell.append(el('span', 'lab', '–'));
    // 119차-2: RK4 조사 연장(완료 전에 센 RK4 포함, 진행률에는 안 더함). 날짜 기준 보기는 그 날 RK4 기록이 없어 '–'
    const pace = withPace ? paceOf(dash, r.name, r.done_m, dash.asOfDay ?? null) : null;
    tr.append(who, el('td', null, `${r.count}개`), el('td', null, km(r.total_m)), el('td', null, km(r.done_m)),
      ...(withPace ? [el('td', 'people-pace', pace == null ? '–' : km(pace))] : []),
      el('td', 'people-rk4', dash.noRk4 ? '–' : km(r.rk4_m)), cell);
    tbody.append(tr);
  }
  if (unassigned.count) {
    const tr = el('tr', 'people-open');
    tr.append(el('td', 'people-name', '미배정'), el('td', null, `${unassigned.count}개`), el('td', null, km(unassigned.total_m)), el('td'), el('td'), el('td'));
    tbody.append(tr);
  }
  table.append(thead, tbody);
  const scroll = el('div', 'scroll people-scroll');
  scroll.append(table);
  return scroll;
}

// 61차(사용자 "일일조사현황을 조사자별 진행 현황으로 바꾸고 … 제일 위에 일일 조사 연장에 날짜별 일일조사완료 현황 합계 연장만"):
// 제목 = 조사자별 진행 현황. 첫 줄 = 일일 조사 연장(◀ 날짜 ▶, 그날 합계만). 그 밑 = 조사자 줄. 조사자마다 그날 메인도로·RK4·골목길·주행은
// [날짜별 자세히]를 펼치면(6차 A~37차 글 그대로). 지난 날 아무 날이나(14일 밖은 daily_done_for로 받아 온다), 오늘 뒤로는 못 감.
function doneSection(dash, handlers = {}) {
  const section = el('section', 'card done-today people-progress');
  const head = el('div', 'card-head done-head');
  const tools = el('div', 'done-tools');
  const adminTools = el('span', 'done-admin');
  const exportTools = el('span');
  tools.append(adminTools, exportTools);
  if (dash.me.is_admin && handlers.onReassign) tools.append(button('재분배', () => handlers.onReassign(dash), 'btn sm reassign-open'));
  head.append(el('h2', null, '조사자별 진행 현황'), tools);

  const dayHead = el('h3', 'done-day-title');
  const input = document.createElement('input');
  input.type = 'date';
  input.id = 'done-date';
  input.min = FIRST_DAY;
  input.max = dash.today;
  input.setAttribute('aria-label', '날짜 고르기');
  const prev = button('이전 날', () => go(-1), 'btn sm');
  const next = button('다음 날', () => go(1), 'btn sm');
  prev.prepend(chevron('M10 4 6 8l4 4')); // 35차: ◀ ▶ 글리프 → 선 아이콘(16px, 1.5)
  next.append(chevron('M6 4l4 4-4 4'));
  const nav = el('span', 'done-nav');
  nav.append(prev, input, next);
  const dayTotal = el('span', 'done-day-total');
  dayTotal.setAttribute('aria-live', 'polite');
  const dayRow = el('div', 'done-day');
  dayRow.append(dayHead, nav);
  // 103차(사용자 「done-day-total 이걸 아예 날짜 선택 밑 칸으로 내려주고 … 숫자 위에 작게 어떤 연장인지 타이틀 달아줘」):
  // 날짜 줄 밑 한 칸 — 작은 제목 + 숫자. 값 = 그날 조사자들이 처음 끝낸 링크 연장 합(메인도로 + RK4 + 골목길, dailyTotalM).
  const daySum = el('div', 'done-day-sum');
  daySum.append(el('span', 'done-day-cap', '그날 새로 끝낸 링크 연장 (조사자 합 · 주행거리 아님)'), dayTotal);

  const detail = el('details', 'done-detail');
  detail.open = detailOpen;
  detail.addEventListener('toggle', () => (detailOpen = detail.open));
  const lines = el('div', 'done-lines');
  detail.append(el('summary', null, '날짜별 자세히'), lines);
  const body = el('div', 'done-body');
  body.append(detail);
  const tableBox = el('div', 'people-box');
  // 101차: 지난 날 기준 누적(progress_as_of) — 이 카드에만 둔다. 대시보드 값이 바뀌어 다시 그리면(계산·완료일·시트 가져오기) 새로 받는다(Codex 101).
  const asOfDays = new Map();
  section.append(head, dayRow, daySum, tableBox, body);

  const pickDay = () => (doneDay && doneDay <= dash.today ? doneDay : dash.today);

  function go(n) {
    const day = shiftDay(pickDay(), n);
    if (day > dash.today || day < FIRST_DAY) return;
    doneDay = day;
    input.value = day;
    paint();
  }

  function showSummary(s, todayWord) {
    lines.replaceChildren();
    body.querySelector('.run-line')?.remove();
    if (!s.computed) {
      dayTotal.textContent = '아직 계산 전입니다';
      lines.append(el('div', 'lab', '계산 전이라 조사자별 줄이 없습니다'));
    } else {
      dayTotal.textContent = distLabel(dailyTotalM(s));
      if (!s.rows.length) lines.append(el('div', 'lab', '그날 완료한 바운더리가 없습니다'));
      else {
        for (const r of s.rows) lines.append(doneLine(r.name, r, todayWord));
        const total = doneLine('도시 합계', s.total, todayWord);
        total.classList.add('total');
        lines.append(total);
      }
    }
    const run = runLineEl(dash);
    if (run) body.append(run);
  }

  // 39차: [시트 업로드] 결과는 카드 밑 줄 대신 대화상자([열기] 링크 같이).
  function paintExport() {
    if (dash.me.is_admin) {
      exportTools.replaceChildren(button('시트 업로드', () => openSheetUpload(dash, (m) => {
        const text = [m.text];
        if (m.url) {
          const a = el('a', null, '시트 열기');
          a.href = m.url;
          a.target = '_blank';
          a.rel = 'noopener';
          text.push(a);
        }
        notice(m.error ? '시트에 올리지 못했습니다' : '시트에 올렸습니다', text, { error: m.error });
      }), 'btn sm'));
    }
  }

  function paint() {
    const day = pickDay();
    const todayWord = day === dash.today ? '오늘 ' : '';
    dayHead.textContent = `일일 조사 연장 (${offLabel(dash, day, md(day))})`;
    next.disabled = day >= dash.today;
    prev.disabled = day <= FIRST_DAY;
    adminTools.replaceChildren(...(dash.me.is_admin ? recomputeControl(dash, day) : []));
    paintExport();
    paintTable(day);

    if (inDashWindow(day, dash.today)) return showSummary(doneSummary(dash, day), todayWord);
    const key = `${dash.city_id}|${day}`;
    const cached = pastDays.get(key);
    if (cached) return showSummary(doneSummary({ ...dash, ...cached }, day, cached.computed), todayWord);
    dayTotal.textContent = '불러오는 중';
    lines.replaceChildren(el('div', 'lab', '불러오는 중'));
    call('daily_done_for', { city_id: dash.city_id, day }, { key: `daily_done_for:${key}` }).then((res) => {
      pastDays.set(key, res);
      if (pickDay() === day && body.isConnected) showSummary(doneSummary({ ...dash, ...res }, day, res.computed), todayWord);
    }, (e) => {
      if (pickDay() !== day || !body.isConnected) return;
      const line = el('span', 'load-error', `${apiErrorText(e, { bad_request: '이 날짜는 볼 수 없습니다' })} `);
      line.append(button('다시 시도', paint, 'btn sm'));
      dayTotal.replaceChildren(line);
      lines.replaceChildren();
    });
  }

  // 101차(사용자 「날짜를 바꾸면 아래 표도 진행률이 해당 날짜 기준 누적진행률로」): 오늘 = 지금 값, 지난 날 = 그 날 기준 누적.
  function paintTable(day) {
    if (day === dash.today) return tableBox.replaceChildren(...peopleTable(dash));
    const key = `${dash.city_id}|${day}`;
    const asOf = (res) => [el('div', 'lab people-asof', `${md(day)} 기준 누적`), ...peopleTable({ ...dash, boundaries: boundariesAsOf(dash.boundaries ?? [], res.done), noRk4: true, asOfDay: day })];
    const cached = asOfDays.get(key);
    if (cached) return tableBox.replaceChildren(...asOf(cached));
    tableBox.replaceChildren(el('div', 'lab people-empty', '불러오는 중'));
    call('progress_as_of', { city_id: dash.city_id, day }, { key: `progress_as_of:${key}` }).then((res) => {
      asOfDays.set(key, res);
      if (pickDay() === day && tableBox.isConnected) tableBox.replaceChildren(...asOf(res));
    }, (e) => {
      if (pickDay() !== day || !tableBox.isConnected) return;
      const line = el('div', 'load-error people-empty', `${apiErrorText(e, { bad_request: '이 날짜는 볼 수 없습니다' })} `);
      line.append(button('다시 시도', () => paintTable(day), 'btn sm'));
      tableBox.replaceChildren(line);
    });
  }

  input.value = pickDay();
  input.addEventListener('change', () => {
    if (input.value && !pickableDay(input.value, dash.today)) return; // 아직 치는 중(덜 된 연도 등) — 그대로 둔다
    doneDay = input.value || null;
    paint();
  });
  paint();
  return section;
}

/**
 * 관리자 [시트 업로드] 대화상자(11차 B): 앱의 지금 값을 도시의 기존 시트 탭에 덮어쓴다. 열면 바로 미리 보기(바뀌는 칸 수)
 * → [업로드] / [취소]. 도시에 연결된 탭이 없으면(또는 그 탭이 시트에서 사라졌으면) 여기서 고르게 하고, 고른 탭으로 올리면 저장된다.
 */
function openSheetUpload(dash, onResult) {
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'sheet-upload-title');
  const title = el('h2', null, '시트 업로드');
  title.id = 'sheet-upload-title';
  const head = el('div', 'dlg-head');
  head.append(title, button('닫기', () => dlg.close()));

  const select = el('select');
  select.id = 'sheet-upload-tab';
  const lab = el('label', null, '덮어쓸 시트 탭');
  lab.htmlFor = select.id;
  const pick = el('div', 'field');
  pick.append(lab, select);
  pick.hidden = true;
  const line = el('p', 'imp-summary', '바뀌는 칸을 세는 중…');
  line.id = 'sheet-upload-preview';
  line.setAttribute('role', 'status');
  const warn = el('ul', 'imp-line');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const go = button('업로드', () => upload(), 'btn primary');
  go.disabled = true;
  const actions = el('div', 'dlg-actions');
  actions.append(button('취소', () => dlg.close()), go);
  // 173차: 다른 시트 파일 주소(비우면 설정의 시트) · 바운더리 4칸만
  const url = el('input');
  url.id = 'sheet-upload-url';
  url.type = 'url';
  url.placeholder = '비우면 설정의 시트';
  const urlLab = el('label', null, '시트 주소');
  urlLab.htmlFor = url.id;
  const urlField = el('div', 'field');
  urlField.append(urlLab, url);
  const only = el('input');
  only.type = 'checkbox';
  only.id = 'sheet-upload-only';
  const onlyLab = el('label', null, ' 골목길 바운더리의 조사자·조사관리·시작일·완료일만(연장·일일 표·새 행은 안 씀)');
  onlyLab.prepend(only);
  const body = el('div', 'dlg-body');
  body.append(urlField, onlyLab, pick, line, warn, msg, actions);
  dlg.append(head, body);

  let tab = null; // 대화상자에서 고른 탭(null = 도시에 연결된 탭)
  let other = null; // 173차: 주소로 고른 시트 { sheet_id, gid? }
  const req = () => ({ city_id: dash.city_id, ...(other ?? {}), ...(tab ? { tab } : {}), ...(only.checked ? { only: 'boundary' } : {}) });
  url.addEventListener('change', () => {
    const v = url.value.trim();
    other = v ? parseSheetUrl(v) : null;
    tab = null;
    select.replaceChildren();
    pick.hidden = true;
    if (v && !other) {
      seq++;
      go.disabled = true;
      line.textContent = '';
      warn.replaceChildren();
      msg.textContent = '구글 시트 주소가 아닙니다';
      return;
    }
    preview();
  });
  only.addEventListener('change', () => preview());
  let seq = 0; // 미리 보기 순번 — 늦게 온 앞 탭의 응답은 버린다(리뷰 M2)
  select.addEventListener('change', () => {
    tab = select.value || null;
    if (tab) return preview();
    seq++; // '탭 고르기'로 되돌림 — 진행 중 미리 보기도 버리고 [업로드]는 꺼 둔다
    go.disabled = true;
    warn.replaceChildren();
    line.textContent = '덮어쓸 탭을 골라 주세요';
  });

  // key 없이 부른다 — 같은 key면 앞 탭의 진행 중 요청을 돌려받는다(api.js 연타 방지).
  async function preview() {
    const my = ++seq;
    go.disabled = true;
    msg.textContent = '';
    warn.replaceChildren();
    line.textContent = '바뀌는 칸을 세는 중…';
    try {
      const p = await call('sheet_upload', req());
      if (my !== seq) return;
      line.textContent = uploadPreviewText(p);
      for (const w of p.warnings) warn.append(el('li', null, w));
      go.disabled = p.cells === 0;
    } catch (e) {
      if (my !== seq) return;
      line.textContent = '';
      if (e.code === 'sheet_tab_missing' || e.code === 'sheet_tab_not_found') return showPicker(e.code === 'sheet_tab_missing' ? '이 도시에 연결된 시트 탭이 없습니다 — 덮어쓸 탭을 골라 주세요' : UPLOAD_ERRORS.sheet_tab_not_found);
      msg.textContent = apiErrorText(e, UPLOAD_ERRORS);
    }
  }

  async function showPicker(text) {
    pick.hidden = false;
    line.textContent = text;
    if (select.options.length) return;
    try {
      const sid = other?.sheet_id ?? dash.sheet_id;
      const { tabs } = await call('sheet_tabs', sid ? { sheet_id: sid } : {});
      select.replaceChildren(new Option('탭 고르기', ''), ...tabs.map((t) => new Option(t.title, t.title)));
    } catch (e) {
      msg.textContent = apiErrorText(e, UPLOAD_ERRORS);
    }
  }

  async function upload() {
    if (!tab && !pick.hidden) return; // 탭을 고르는 중엔 올리지 않는다
    seq++;
    go.disabled = true;
    msg.textContent = '';
    line.textContent = '시트에 쓰는 중…';
    try {
      const res = await call('sheet_upload', { ...req(), apply: true }, { key: 'sheet_upload_apply' });
      onResult(exportLine(res));
      dlg.close();
    } catch (e) {
      line.textContent = '';
      msg.textContent = apiErrorText(e, UPLOAD_ERRORS);
      go.disabled = false;
    }
  }

  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  preview();
}

/** 관리자 [다시 계산] + 막는 이유(안내, role 없음) + 요청 오류(role=alert, 리뷰 M2). */
function recomputeControl(dash, day) {
  const block = recomputeBlock(day, dash.today, dash.last_run);
  const hint = el('span', 'lab', block ?? (runStale(dash.last_run) ? STALE_RUN_TEXT : ''));
  const msg = el('span', 'load-error');
  msg.setAttribute('role', 'alert');
  const go = button('다시 계산', async () => {
    msg.textContent = '';
    go.disabled = true;
    try {
      await call('compute_request', { day }, { key: 'compute_request' });
      document.dispatchEvent(new CustomEvent(REFRESH_EVENT)); // 마지막 계산 줄이 '계산 중…'으로
    } catch (e) {
      msg.textContent = computeErrorText(e, day, dash.today);
      go.disabled = false;
      // 502 dispatch_failed면 서버가 run을 이미 failed로 닫았다 — 마지막 계산 줄을 바로 맞춘다(리뷰 M4)
      if (e.code === 'dispatch_failed') document.dispatchEvent(new CustomEvent(REFRESH_EVENT));
    }
  });
  go.disabled = block != null;
  return [go, hint, msg];
}

/** target(#app)에 KPI·일일 조사 완료 현황·오늘 제출·일일 조사거리를 그린다. 도시가 없으면 빈 상태 문구만. */
export function renderDashboard(target, dash, handlers) {
  if (dash.city_id == null) {
    target.replaceChildren(el('p', 'empty-city', '관리자가 도시를 추가하면 여기에 보입니다'));
    return;
  }
  // 38차(사용자 "일일조사완료 현황은 원래 있던 곳에, 진행률 밑에"): KPI → 일일 조사 완료 현황 → 오늘 제출(업로드) →
  // [main.js가 현황 표·영상 조사 현황] → 일일 조사거리 → [main.js가 접는 지도]. 36차의 "390px 첫 화면에 업로드"보다 이 순서가 먼저.
  // 41차: 위 칸(.top) = KPI · 일일 조사 완료 현황 · 오늘 제출. 46차: 지도 패널은 main.js가 현황 표 옆(.bnd-split)에
  const top = el('div', 'top');
  top.append(kpiSection(dash), doneSection(dash, handlers), todaySection(dash, handlers));
  target.replaceChildren(top, dailySection(dash));
}

// ---- Task 20b: 조사기간 설정 대화상자(관리자, header.js의 탭 줄 메뉴에서 바로 연다) ----

// 리뷰 fix round 1: 대화상자를 연 시점의 dash는 main.js의 current가 그사이(백그라운드 폴링·visibilitychange
// 새로고침) 다른 객체로 바뀌면 고아가 된다 — 그 dash를 직접 고쳐 .period-line만 바꾸면(이전 방식) 화면이
// 진짜 current를 반영하지 못하고, 배분 화면은 새로고침 전까지 옛 조사기간을 계속 쓴다. 그래서 저장 성공
// 뒤엔 이 dash를 건드리지 않고 document에 이벤트만 쏜다 — main.js가 REFRESH_EVENT를 듣고 자기 current로
// 정상 refresh()를 돌린다(거기서 이미 .cols까지 다시 그린다). city_import.js/sheet_import.js/assign.js의
// onDone 패턴과 같은 목적을 main.js를 고치지 않던 이전 버전 대신 main.js를 고쳐서 이룬다.
export const REFRESH_EVENT = 'dashboard:refresh';

function dateField(label, id, value) {
  const input = document.createElement('input');
  input.type = 'date';
  input.id = id;
  input.value = value ?? '';
  const lab = document.createElement('label');
  lab.htmlFor = id;
  lab.textContent = label;
  const wrap = el('div', 'field');
  wrap.append(lab, input);
  return { wrap, input };
}

/** city_import.js/sheet_import.js와 같은 이유로 document.body에 붙는 <dialog>(60초 폴링의 영향을 안 받음).
 * dash = app_dashboard 응답(그 시점 값, city_id만 쓴다) — 성공하면 dash를 고치지 않고 REFRESH_EVENT를 쏜다
 * (위 주석). 13차(사용자 2026-11-05): 메인도로·골목길 함께 도시 조사기간 하나(cities.period_*) — main_period_*는 안 쓴다. */
export function openPeriodDialog(dash) {
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'period-title');
  const title = el('h2', null, '조사기간');
  title.id = 'period-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  head.append(title, closeBtn);

  const from = dateField('시작일', 'period-from', dash.period_from);
  const to = dateField('종료일', 'period-to', dash.period_to);
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const saveBtn = button('저장', () => save(from.input.value || null, to.input.value || null), 'btn primary');
  const clearBtn = button('해제', () => save(null, null), 'btn');
  const actions = el('div', 'dlg-actions');
  actions.append(clearBtn, saveBtn);

  const body = el('div', 'dlg-body');
  body.append(from.wrap, to.wrap, msg, actions);
  dlg.append(head, body);

  async function save(fromValue, toValue) {
    msg.textContent = '';
    saveBtn.disabled = true;
    clearBtn.disabled = true;
    try {
      await call('city_set_period', { city_id: dash.city_id, from: fromValue, to: toValue }, { key: 'city_set_period' });
      document.dispatchEvent(new CustomEvent(REFRESH_EVENT));
      dlg.close();
    } catch (e) {
      msg.textContent = apiErrorText(e, {
        forbidden: '관리자만 할 수 있습니다',
        not_found: '도시를 찾을 수 없습니다',
        bad_request: '시작일·종료일을 다시 확인해 주세요',
      });
      saveBtn.disabled = false;
      clearBtn.disabled = false;
    }
  }

  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}
