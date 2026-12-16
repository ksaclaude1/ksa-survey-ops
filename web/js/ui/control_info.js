// 34차 통제정보(사용자 요청 2026-11-07): 도시 탭 오늘 카드의 [통제정보 내려받기](누구나) + [설정] → 통제정보(OCI) 칸(관리자).
// 러너(ci/digging.py)가 매일 06:30 리야드에 SDI 굴착(통제구간) 중 진행 중인 것을 도시별 SHP zip으로 Drive 시스템/통제정보/{날짜}/ 에 쌓는다.
// dash.control = control_info_status 응답(main.js가 같이 받는다, 못 받으면 null = 버튼 없음). PAR(OCI 링크)는 화면에 다시 오지 않는다.
import { el, button, notice } from './dom.js';
import { call, callBytesRanged } from '../api.js';
import { apiErrorText, githubFailReason } from './errors.js';
import { saveFile } from './savedir.js';

// control_info.ts PAR_RE와 같다(끝 '/'는 없으면 붙여 본다).
export const PAR_RE = /^https:\/\/[A-Za-z0-9.-]+\.oci\.customer-oci\.com\/p\/[^/\s<>|]+\/n\/[^/\s<>|]+\/b\/prod_partner_common\/o\/$/;
export const PAR_EXPIRED = 'PAR 만료';

/** 붙여 넣은 PAR → 저장할 값(끝 '/' 붙임) | null(모양이 틀림). */
export function parValue(raw) {
  const v = String(raw ?? '').trim();
  const url = v.endsWith('/') ? v : `${v}/`;
  return PAR_RE.test(url) ? url : null;
}

const nf = new Intl.NumberFormat('ko-KR');

/** control_info_status → {enabled, text, warn} | null(못 받음). warn = 지난 파일은 있지만 마지막 받기가 PAR 만료(새 것이 안 옴). */
export function controlState(ci, isAdmin) {
  if (!ci) return null;
  const expired = ci.run?.status === '실패' && ci.run?.error === PAR_EXPIRED;
  const who = isAdmin ? '[설정]에서 새 링크를 넣어 주세요' : '관리자에게 알려 주세요';
  const latest = ci.latest;
  if (!latest) {
    return { enabled: false, text: expired ? `${PAR_EXPIRED} — ${who}` : '아직 받은 통제정보가 없습니다', warn: null };
  }
  const warn = expired ? `${PAR_EXPIRED} — ${who}` : null;
  // 39차: '없음'에 이유가 있으면(아마나를 못 골랐음·리야드) 그 글 그대로 — 조사자가 관리자에게 알리게
  if (latest.status === '없음') return { enabled: false, text: latest.error || `진행 중 통제구간 없음 · ${latest.day} 기준`, warn };
  return { enabled: true, text: `통제구간 ${nf.format(latest.count ?? 0)}건 · ${latest.day} 기준`, warn };
}

const UPDATED = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** 39차: 최신 '완료' 파일을 만든 시각(finished_at) → '최신 업데이트 YYYY-MM-DD HH:mm'(리야드 — 앱의 다른 시각과 같음). 없으면 null. */
export function updatedText(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  const p = Object.fromEntries(UPDATED.formatToParts(d).map((x) => [x.type, x.value]));
  return `최신 업데이트 ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** 내려받기 본문 — 최신이어도 늘 고른 날을 보낸다(리뷰 m5: 화면을 연 사이 새 '완료'가 생겨도 받은 파일과 이름이 맞게). */
export function downloadBody(cityId, chosen) {
  return { city_id: cityId, day: chosen.day };
}

// ---- 42차(사용자 "통제정보 등 두개 이상의 파일을 받아야 하면 zip 파일로 받자" · "파일명은 {도시}_통제구간_{날짜}.zip 으로"):
// 38차 A3·39차 A2-2의 폴더 고르기·zip 풀기를 없앴다 — 서버 zip 그대로 브라우저 다운로드 폴더로. 이름은 화면이 정한다(Drive엔 옛
// 이름 {도시}_공사구간_{날짜}.zip 파일이 남아 있다 — 서버는 이름이 아니라 control_info 행의 file_id로 찾는다). 날짜 = 그 파일의 '기준' 날.
export const ciFileName = (city, day) => `${city || '도시'}_통제구간_${String(day).replaceAll('-', '')}.zip`;
export const ciDoneText = (count, day) => `통제구간 ${nf.format(count ?? 0)}건 · ${day} 기준 — 다운로드 폴더에 zip으로 받았습니다`;

// 받는 중·고른 날 — 60초 폴링이 다시 그려도 남게 모듈에 둔다(도시가 바뀌면 고른 날은 버린다). 결과·오류는 39차부터 대화상자.
let busy = false;
let picked = { city: null, day: null };
let lastDash = null;

function redraw() {
  document.querySelector('.ci-dl')?.replaceWith(controlInfoControl(lastDash));
}

/** 오늘 카드의 (파일 있는 날이 둘 이상이면) 날짜 고르기 + 안내 + 맨 오른쪽 [통제정보 내려받기](밑에 작은 글씨로 최신 업데이트 시각, 39차). */
export function controlInfoControl(dash) {
  lastDash = dash;
  const wrap = el('span', 'ci-dl');
  const ci = dash.control;
  const st = controlState(ci, dash.me?.is_admin);
  if (!st) return wrap;
  if (picked.city !== dash.city_id) {
    picked = { city: dash.city_id, day: null };
  }
  const days = ci.days ?? [];
  const chosen = (st.enabled && days.find((d) => d.day === picked.day)) || (st.enabled ? days[0] : null);
  const btn = button(busy ? '내려받는 중…' : '통제정보 내려받기', download);
  btn.disabled = !st.enabled || busy || !chosen;
  if (st.enabled && days.length > 1) {
    const select = document.createElement('select');
    select.id = 'ci-day'; // 오늘 카드엔 하나뿐(captureFocus가 id로 되돌린다)
    select.setAttribute('aria-label', '통제정보 날짜 골라 받기');
    select.append(...days.map((d, i) => new Option(i === 0 ? `${d.day} (최신)` : d.day, d.day)));
    select.value = chosen.day;
    select.addEventListener('change', () => {
      picked.day = select.value;
      redraw();
      document.getElementById('ci-day')?.focus();
    });
    wrap.append(select);
  }
  const text = chosen && chosen.day !== days[0]?.day ? `통제구간 ${nf.format(chosen.count ?? 0)}건 · ${chosen.day} 기준` : st.text;
  wrap.append(el('span', 'lab ci-hint', text));
  if (st.warn) wrap.append(el('span', 'load-error ci-warn', ` ${st.warn}`));
  const col = el('span', 'ci-btn'); // 39차(사용자 "버튼 제일 오른쪽, 밑에 작은 글씨로 최신 업데이트 날짜랑 시간")
  col.append(btn);
  const updated = st.enabled ? updatedText(days[0]?.finished_at) : null;
  if (updated) col.append(el('small', 'ci-updated', updated));
  wrap.append(col);
  return wrap;

  async function download() {
    if (busy || !chosen) return;
    busy = true;
    redraw();
    const body = downloadBody(dash.city_id, chosen);
    const fetchBytes = async () => {
      try {
        return await callBytesRanged('control_info_get', body, chosen.size);
      } catch (err) {
        if (err?.code !== 'changed') throw err;
        // 받는 사이 같은 날 파일이 다시 만들어짐 — 새 크기로 처음부터 한 번만 다시.
        const now = await call('control_info_status', { city_id: dash.city_id });
        return callBytesRanged('control_info_get', body, now.days?.find((d) => d.day === chosen.day)?.size);
      }
    };
    const name = ciFileName(dash.cities?.find((c) => c.id === dash.city_id)?.name, chosen.day);
    let done = null;
    let error = null;
    try {
      await saveFile(null, name, await fetchBytes(), 'application/zip'); // 100 MB 넘으면 Blob(조각 받기) — 그대로 내려받기
      done = ciDoneText(chosen.count, chosen.day);
    } catch (err) {
      error = apiErrorText(err, {
        not_found: '파일을 찾지 못했습니다 — 새로고침해 주세요',
        too_large: '파일이 너무 큽니다(300 MB 넘음) — 관리자에게 알려 주세요',
        changed: '파일이 바뀌었습니다 — 새로고침 뒤 다시 받아 주세요',
        fallback: '내려받지 못했습니다 — 다시 눌러 주세요',
      });
    }
    busy = false;
    redraw();
    if (done) await notice('저장했습니다', done); // 39차: 작은 줄 대신 대화상자
    else if (error) await notice('저장하지 못했습니다', error, { error: true });
    if (done || error) document.querySelector('.ci-btn button')?.focus(); // 리뷰 m5: redraw로 바뀐 버튼에 포커스를 되돌린다
  }
}

// ---- [설정] → 통제정보(OCI) — 관리자 ----

const ymd = (iso) => (iso ? new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Asia/Riyadh' }) : '');

/** control_info_admin → PAR 줄. 40차: '설정됨 (날짜 저장)'의 날짜는 줄에서 빼 툴팁으로(parTitle). */
export function parLine(info) {
  return info?.par_set ? 'PAR: 설정됨' : 'PAR: 설정 안 됨 — 아래에 링크를 넣어 주세요';
}

/** PAR 줄 툴팁 — 저장한 날(리야드). 설정 안 됐으면 ''. */
export function parTitle(info) {
  return info?.par_set ? `${ymd(info.par_saved_at)} 저장` : '';
}

/** control_info_admin.run → 마지막 받기 줄. */
export function runLine(run) {
  if (!run) return '마지막 받기: 아직 없음 — 매일 06:30(리야드)에 받습니다';
  const head = `마지막 받기: ${run.day}`;
  if (run.status === '대기' || run.status === '받는 중') return `${head} · ${run.status}…`;
  if (run.status === '실패') {
    return run.error === PAR_EXPIRED ? `${head} · ${PAR_EXPIRED} — 새 링크를 넣어 주세요` : `${head} · 실패 — ${run.error ?? '알 수 없음'}`;
  }
  const counts = run.total != null ? ` — 원본 ${nf.format(run.total)}건 중 진행 중 ${nf.format(run.kept ?? 0)}건` : '';
  return `${head} · 완료${counts}`;
}

export function controlInfoAdminField() {
  const wrap = el('div', 'field ci-admin');
  const lab = el('label', null, '통제정보(OCI) 링크');
  lab.htmlFor = 'settings-par';
  const par = el('p', 'field-note ci-par', 'PAR: 확인 중…');
  const run = el('p', 'field-note ci-run', '');
  const input = el('input');
  input.type = 'password'; // 비밀값 — 화면에 그대로 보이지 않게(저장 뒤엔 비운다, 서버도 다시 안 준다)
  input.id = 'settings-par';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = 'https://….oci.customer-oci.com/p/…/b/prod_partner_common/o/';
  // 39차: 결과·오류는 작은 줄(.dlg-msg) 대신 대화상자(notice)
  const say = (title, text, error = false) => notice(title, text, { error });
  const save = button('링크 적용', saveIt);
  const now = button('지금 받기', requestIt);
  const actions = el('div', 'dlg-actions');
  actions.append(save, now);
  wrap.append(lab, par, run, input, el('p', 'field-note', 'SDI 굴착(통제구간) 통제정보 — 매일 06:30(리야드)에 받아 도시별 SHP로 둡니다. 링크가 만료되면 새 링크를 넣어 주세요.'),
    actions);

  const show = (info) => {
    par.textContent = parLine(info);
    par.title = parTitle(info);
    run.textContent = runLine(info?.run);
    run.classList.toggle('load-error', info?.run?.status === '실패');
  };
  const refresh = () => call('control_info_admin').then(show, () => (par.textContent = 'PAR: 정보를 못 읽었습니다'));
  refresh();

  async function saveIt() {
    const url = parValue(input.value);
    if (!url) {
      say('저장하지 못했습니다', '링크 모양이 맞지 않습니다 — prod_partner_common 버킷의 PAR 주소(https://…/o/)를 넣어 주세요', true);
      return;
    }
    save.disabled = true;
    try {
      show(await call('control_info_par_set', { url }, { key: 'control_info_par_set' }));
      input.value = '';
      say('저장했습니다', 'PAR를 저장했습니다 — [지금 받기]로 바로 확인할 수 있습니다');
    } catch (e) {
      say('저장하지 못했습니다', apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', bad_request: '링크 모양이 맞지 않습니다', fallback: '저장하지 못했습니다 — 다시 시도해 주세요' }), true);
    }
    save.disabled = false;
  }

  async function requestIt() {
    now.disabled = true;
    try {
      await call('control_info_request', {}, { key: 'control_info_request' });
      await refresh();
      say('요청했습니다', '받기를 요청했습니다 — 몇 분 뒤 [설정]을 다시 열어 결과를 확인하세요');
    } catch (e) {
      say('요청하지 못했습니다', apiErrorText(e, {
        conflict: '이미 받는 중입니다 — 잠시 뒤 다시 확인하세요',
        github_not_configured: 'GitHub 연결 전이라 요청할 수 없습니다',
        dispatch_failed: '요청을 보내지 못했습니다 — 다시 시도해 주세요',
        forbidden: '관리자만 할 수 있습니다',
        fallback: '요청하지 못했습니다 — 다시 시도해 주세요',
      }) + (e?.code === 'dispatch_failed' ? githubFailReason(e) : ''), true);
    }
    now.disabled = false;
  }
  return wrap;
}

// ---- 12-09 [설정] → N1 업로드(OCI) PAR — 관리자(사용자 「업로드 PAR가 매달 바껴서 통제정보 OCI 링크처럼 넣는 칸」) ----
// 관리자 업로더 [N1 업로드]가 이 값을 받아 iWizard 「OCI 데이터 업로드」의 업로드 PAR 칸에 넣는다. 화면엔 설정 여부·저장 날짜만.
export const N1_PAR_RE = /^https:\/\/[A-Za-z0-9.-]+\.oci\.customer-oci\.com\/p\/[^/\s<>|]+\/n\/[^/\s<>|]+\/b\/[^/\s<>|]+\/o\/?$/;
export const n1ParValue = (raw) => {
  const v = String(raw ?? '').trim();
  return N1_PAR_RE.test(v) ? v : null;
};

export function n1ParAdminField() {
  const wrap = el('div', 'field ci-admin');
  const lab = el('label', null, 'N1 업로드(OCI) PAR');
  lab.htmlFor = 'settings-n1-par';
  const par = el('p', 'field-note ci-par', 'PAR: 확인 중…');
  const input = el('input');
  input.type = 'password'; // 비밀값 — 저장 뒤 비운다, 서버도 화면엔 다시 안 준다
  input.id = 'settings-n1-par';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = 'https://….oci.customer-oci.com/p/…/n/…/b/…/o/';
  const say = (title, text, error = false) => notice(title, text, { error });
  const show = (info) => {
    par.textContent = parLine(info);
    par.title = parTitle(info);
  };
  const save = button('링크 적용', async () => {
    const url = n1ParValue(input.value);
    if (!url) return say('저장하지 못했습니다', '링크 모양이 맞지 않습니다 — iWizard 「OCI 데이터 업로드」에 넣던 업로드 PAR 주소(https://…/o/)를 넣어 주세요', true);
    save.disabled = true;
    try {
      show(await call('n1_par_set', { url }, { key: 'n1_par_set' }));
      input.value = '';
      say('저장했습니다', 'N1 업로드 PAR를 저장했습니다 — 관리자 업로더 [N1 업로드]가 이 링크로 올립니다');
    } catch (e) {
      say('저장하지 못했습니다', apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', bad_request: '링크 모양이 맞지 않습니다', fallback: '저장하지 못했습니다 — 다시 시도해 주세요' }), true);
    }
    save.disabled = false;
  });
  const actions = el('div', 'dlg-actions');
  actions.append(save);
  wrap.append(lab, par, input, el('p', 'field-note', '관리자 업로더 [N1 업로드]가 iWizard 「OCI 데이터 업로드」(/delivery/road_control)에 쓰는 링크 — 매달 바뀌면 새 링크를 넣어 주세요.'), actions);
  call('n1_par_info').then(show, () => (par.textContent = 'PAR: 정보를 못 읽었습니다'));
  return wrap;
}
