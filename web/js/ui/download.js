// 96차(사용자 2026-11-12 "조사 DB, ETC, 공사정보도 날짜 선택해서 내려 받을 수 있게 … 내려받기 버튼을 하나 만들고 제일 오른쪽으로 빼서
// 누르면 날짜선택(당일날짜디폴트), 다운받을 데이터 체크 … 날짜랑 내려받기 버튼이랑 가까이" · 「모달창으로 띄워줘」): 오늘 카드 맨 오른쪽 [내려받기] 하나 →
// 대화상자에 받을 것 체크(조사DB·ETC·공사정보) + 날짜(오늘 기본) 바로 옆 [받기]. 예전 [조사DB 내려받기]·[ETC 내려받기]·[공사정보 내려받기]를 합침.
// 조사DB = 오늘 제출 배지로 고른 조사자(69차 그대로)의 그날 파일, ETC = 그날 병합본, 공사정보 = 그날 새 건 zip(96차). 통제정보는 따로(그대로).
import { call, callBytes, callBytesRanged } from '../api.js';
import { el, button, notice } from './dom.js';
import { saveFile } from './savedir.js';
import { zipStore } from '../lib/zip.js';
import { apiErrorText } from './errors.js';
import { surveyDownload, surveyPicked } from './surveydb.js';
import { canView } from '../lib/roles.js';

export const KINDS = [['survey', '조사DB'], ['etc', 'ETC'], ['road', '공사정보']];

// 고른 날·체크·받는 중 — 다음에 열어도 남게 모듈에 둔다.
const state = { day: null, kinds: { survey: true, etc: true, road: true }, busy: false, msg: '' };
let last = null;

function redraw() {
  globalThis.document?.querySelector('.dl-menu')?.replaceWith(downloadMenu(last)); // 테스트(Node)엔 화면이 없다
}

/** 고른 날(없거나 오늘 뒤면 오늘). */
export function pickedDay(day, today) {
  return day && day <= today ? day : today;
}

/** ETC 상태 → 못 받는 이유(받을 수 있으면 null). */
/** ETC 내려받기 폴더·zip 이름: 'YYYYMMDD_ETC'. */
export const etcFolder = (day) => `${String(day).replaceAll('-', '')}_ETC`;

export function etcMissing(st) {
  if (st?.status === '완료' && st.size) return null;
  if (st?.status === '없음') return '그날 ETC가 없습니다';
  if (st?.status === '대기' || st?.status === '병합 중') return '아직 병합 중입니다';
  if (st?.status === '실패') return '병합이 실패했습니다';
  if (st && st.status == null) return '아직 병합 전입니다';
  return '그날 병합본이 없습니다';
}

export function downloadMenu(dash) {
  if (last && last.today !== dash.today) state.day = null; // 102차: 오늘 제출에서 다른 날로 가면 대화상자 날짜도 그 날부터
  last = dash;
  const wrap = el('span', 'dl-menu');
  const toggle = button(state.busy ? state.msg || '받는 중…' : '조사 DB 내려받기', () => openDialog(dash), 'btn sm'); // 103차 이름·크기([다음 날]과 같게)
  toggle.id = 'dl-toggle';
  toggle.disabled = state.busy;
  toggle.setAttribute('aria-haspopup', 'dialog');
  wrap.append(toggle);
  if (canView(dash.me)) { // 171차: 열람자도 SHP 받기·iWizard 요청
    const shpBtn = button(shp.busy ? shp.msg || '받는 중…' : '조사 SHP 내려받기', () => openShpDialog(dash), 'btn sm');
    shpBtn.disabled = shp.busy;
    shpBtn.setAttribute('aria-haspopup', 'dialog');
    wrap.append(shpBtn, button('iWizard 업로드 요청', () => openWizardRequest(dash), 'btn sm'));
  }
  return wrap;
}

// 169차 [조사 SHP 내려받기](관리자): iWizard가 추출해 Drive 조사DB/shp/YYYYMMDD에 올린 SHP 결과(설치 ZIP 아님)를 날짜별 ZIP 하나로.
// 목록·토큰은 shp_list(서버), 파일은 브라우저가 Drive에서 바로(Supabase 전송량 안 씀). 덜 올라간 결과(자리표시·.shp 짝 빠짐)는 받지 않는다.
const shp = { day: null, busy: false, msg: '' };

// 12-17 사용자 「20261217_survey_Data.zip 이 포맷으로 … 바로 이 포맷으로 내려받기」: 실행기 v21부터 Drive에 이 zip 하나 — 그대로 받는다.
// 옛 날짜(낱개 파일)는 브라우저가 같은 이름의 zip으로 묶는다.
export const shpZipName = (day) => `${String(day).replaceAll('-', '')}_survey_Data.zip`;

/** shp_list 결과 → 못 받는 이유(받을 수 있으면 null). */
export function shpProblem(list) {
  if (!list?.files?.length) return '그날 SHP 결과가 없습니다(iWizard 추출·전송 전)';
  const bad = list.incomplete ?? [];
  if (list.placeholders || bad.length) return `아직 전송이 끝나지 않은 결과가 있습니다${bad.length ? ` (${bad.join(', ')})` : ''} — 전송이 끝난 뒤 다시 받아 주세요`;
  return null;
}

async function driveGet(f, token, fetchFn) {
  const r = await fetchFn(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}?alt=media`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = new Uint8Array(await r.arrayBuffer());
  if (data.length !== f.size) throw new Error('size');
  return data;
}

/** deps는 테스트용. day = 'YYYY-MM-DD'. 반환 = 못 받은 이유(받았으면 null). */
export async function runShp(dash, day, deps = {}) {
  if (shp.busy) return '받는 중';
  const d = { call, fetch: (...a) => globalThis.fetch(...a), save: saveFile, note: notice, ...deps };
  const step = (t) => {
    shp.msg = t;
    redraw();
  };
  shp.busy = true;
  let why = null;
  try {
    step('SHP 목록 확인 중');
    const list = await d.call('shp_list', { day: day.replaceAll('-', '') }, { timeout: 90_000 });
    why = shpProblem(list);
    if (!why) {
      const got = new Map();
      const failed = [];
      let next = 0;
      const worker = async () => {
        while (next < list.files.length) {
          const f = list.files[next++];
          step(`SHP 받는 중 ${got.size + failed.length + 1}/${list.files.length}`);
          try {
            got.set(f.path, await driveGet(f, list.access_token, d.fetch));
          } catch {
            failed.push(f.path);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, list.files.length) }, worker));
      if (failed.length) why = `파일 ${failed.length}개를 받지 못했습니다 — 다시 시도해 주세요`;
      else {
        step('zip 만드는 중');
        const name = shpZipName(day);
        const ready = list.files.length === 1 && list.files[0].path === name; // 서버가 준 zip 그대로
        await d.save(null, name, ready ? got.get(name) : zipStore(list.files.map((f) => ({ name: f.path, data: got.get(f.path) }))), 'application/zip');
        const skipped = list.skipped_names?.length ? ` · 이름 때문에 뺀 파일 ${list.skipped_names.length}개: ${list.skipped_names.join(', ')}` : '';
        await d.note('내려받았습니다', `${name} — 파일 ${list.files.length}개${skipped}`);
      }
    }
  } catch (e) {
    why = `SHP 목록을 불러오지 못했습니다 — ${apiErrorText(e, { forbidden: '관리자만 받을 수 있습니다', fallback: '다시 시도하세요' })}`;
  } finally {
    shp.busy = false;
    shp.msg = '';
    redraw();
  }
  if (why) await d.note('조사 SHP를 받지 못했습니다', `${day} — ${why}`, { error: true });
  return why;
}

function openShpDialog(dash) {
  const dlg = el('dialog', 'dlg dl-dialog');
  dlg.setAttribute('aria-label', '조사 SHP 내려받기');
  const head = el('div', 'dlg-head');
  head.append(el('h2', null, '조사 SHP 내려받기'), button('닫기', () => dlg.close()));
  const body = el('div', 'dlg-body');
  const date = document.createElement('input');
  date.type = 'date';
  date.setAttribute('aria-label', 'SHP 날짜');
  date.max = dash.today;
  date.value = pickedDay(shp.day ?? state.day, dash.today);
  const go = button('받기', () => {
    shp.day = date.value;
    dlg.close();
    runShp(dash, date.value);
  }, 'btn primary');
  date.addEventListener('input', () => (go.disabled = !date.value));
  const row = el('div', 'dl-row');
  row.append(date, go);
  body.append(row, el('p', 'dl-hint', 'iWizard에서 추출해 Drive에 올린 그날 SHP 결과를 YYYYMMDD_survey_Data.zip 하나로 받습니다'));
  dlg.append(head, body);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  date.focus();
  return dlg;
}

// 169차 iWizard 작업 대기열 — 회사 랩탑 실행기(ci/iwizard_agent.py)가 선점해 단계를 기록한다. 그날 요청들의 상태 한 줄.
const IW_STAGE = { downloading: '조사DB 받는 중', uploading: 'iWizard 업로드 중', extracting: 'SHP 추출 중', publishing: 'Drive 전송 중' };
/** 177차: 조사DB 이름 + 영상조사DB 이름(뒤에 '(영상)'). 12-09: 앞선 날(more) 이름도. */
const namesOf = (j) => [...(j.names ?? []), ...(j.videos ?? []).map((n) => `${n}(영상)`)];
export const jobNames = (j) => [...new Set([...(j.more ?? []).flatMap(namesOf), ...namesOf(j)])].join(', ');
/** 12-09: 'MM-DD' 또는 여러 날이면 'MM-DD+MM-DD+…'(오름차순, 마지막 = 차수 날). */
export const jobDays = (j) => [...(j.more ?? []).map((m) => m.day), j.day].map((d) => String(d).slice(5)).join('+');
export function jobText(j) {
  const who = `#${j.id} · ${j.more?.length ? `${jobDays(j)} · ` : ''}${jobNames(j)}`;
  if (j.status === 'pending') return `${who} — 대기 중(회사 랩탑이 가져가기 전)`;
  if (j.status === 'claimed') return `${who} — 진행 중: ${IW_STAGE[j.stage] ?? j.stage ?? '시작'}`;
  if (j.status === 'done') return `${who} — 완료 · [조사 SHP 내려받기]로 받으세요`;
  if (j.status === 'needs_review') return `${who} — 확인 필요: ${j.error || 'iWizard 업로드 결과를 확인하세요'} (자동으로 다시 하지 않습니다)`;
  if (j.status === 'failed') return `${who} — 실패: ${j.error || '이유 없음'} · 다시 요청할 수 있습니다`;
  if (j.status === 'cancelled') return `${who} — 취소됨${j.error ? ` (${j.error})` : ''}`;
  return `${who} — ${j.status}`;
}
/** 180차: 대기·받는 중만 취소(업로드 시작 뒤엔 iWizard 결과를 몰라 안 됨 — 서버도 409). */
export const canCancel = (j) => j.status === 'pending' || (j.status === 'claimed' && j.stage === 'downloading');

/** 12-09: today('YYYY-MM-DD')부터 n일 거슬러(오늘 먼저). */
export function recentDays(today, n = 7) {
  const t = Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10));
  return Array.from({ length: n }, (_, i) => new Date(t - i * 86_400_000).toISOString().slice(0, 10));
}
/** 12-09(사용자 「하나만 선택하면 그 날을 차수로, 여러 날을 선택하면 제일 최근날 차수로 한 폴더로」): 고른 것 → 요청 하나
 * {day: 고른 것이 있는 가장 최근 날(= 차수), names, videos, more: 앞선 날들(오름차순)} | null(아무것도 안 고름). */
export function wizardRequest(picks) {
  const days = Object.keys(picks).sort()
    .map((day) => ({ day, names: picks[day].names ?? [], videos: picks[day].videos ?? [] }))
    .filter((r) => r.names.length + r.videos.length > 0);
  if (!days.length) return null;
  const last = days.pop();
  return days.length ? { ...last, more: days } : last;
}

// 12-09(사용자 「서버가 문제 있는 날 내일이나 그 다음 날 2~3일치를 한 번에 올려야 돼」): 최근 7일 중 여러 날을 골라 한 번에 —
// 날마다 요청 하나(옛 날부터), 회사 랩탑이 차례로 가져간다. 날을 켜면 그날 조사DB·영상조사DB 이름을 서버에서 받아 다 체크해 둔다.
function openWizardRequest(dash) {
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-label', 'iWizard 업로드 요청');
  const body = el('div', 'dlg-body');
  const days = recentDays(dash.today);
  const picked = new Map(); // day → {box: 날 체크, boxes: 이름 체크들, sec: 칸}
  const status = el('p');
  status.setAttribute('role', 'status');
  const allBoxes = () => [...picked.values()].flatMap((p) => p.boxes);
  const sync = () => { send.disabled = !allBoxes().some((b) => b.checked && !b.disabled); };
  const send = button('요청 등록', async () => {
    const picks = {};
    for (const [day, p] of picked) {
      const pick = (kind) => p.boxes.filter((b) => b.checked && b.dataset.kind === kind).map((b) => b.value);
      picks[day] = { names: pick('survey'), videos: pick('video') };
    }
    const req = wizardRequest(picks);
    if (!req || send.disabled) return;
    send.disabled = true;
    const lock = (on) => { for (const b of [...allBoxes(), ...dayBoxes]) b.disabled = on; };
    lock(true);
    try {
      const id = await call('iwizard_request', req);
      dlg.close();
      await notice('iWizard 요청 등록', `요청 #${id} · ${jobDays(req)} · ${Number(req.day.slice(-2))}차 · ${jobNames(req)} — 회사 랩탑이 차례로 가져가 iWizard 업로드·SHP 추출까지 합니다. 진행은 이 창을 다시 열면 보입니다`);
    } catch (e) {
      status.textContent = apiErrorText(e, { conflict: '그날 같은 조사자가 든 iWizard 요청이 이미 대기·진행 중입니다 — 끝난 뒤 다시 요청하세요', // 12-16
        fallback: '요청을 등록하지 못했습니다' });
      lock(false);
      sync();
    }
  }, 'btn primary');
  body.append(el('h2', null, 'iWizard 업로드 요청'), el('p', 'muted', '한 날만 고르면 그날 차수로 올립니다. 여러 날을 고르면 가장 최근 날 차수로, 사람마다 한 폴더로 합쳐 한 번에 올립니다(etc.db는 가장 최근 날 것).'));
  const dayRow = el('div', 'iw-days');
  const secs = el('div', 'iw-secs');
  const dayBoxes = [];
  // 12-09(사용자 「이름이랑 체크박스 정렬 깔끔하게 · 디폴트 체크는 조사DB의 일반 조사자들만」): 이름 칸 격자(.iw-names), 현장 조사자·영상조사DB는 미리 체크 안 함
  const nameBox = (grid, p, name, kind, checked, tag) => {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = name;
    box.dataset.kind = kind;
    box.checked = checked;
    box.onchange = sync;
    p.boxes.push(box);
    const label = el('label', 'iw-name');
    label.append(box, el('span', null, name));
    if (tag) label.append(el('span', 'iw-tag', tag));
    grid.append(label);
  };
  const nameGroup = (sec, p, title, list, kind, isChecked, tagOf, empty) => {
    sec.append(el('h4', null, title));
    if (!list.length) return sec.append(el('p', 'muted', empty));
    const grid = el('div', 'iw-names');
    for (const n of list) nameBox(grid, p, n, kind, isChecked(n), tagOf(n));
    sec.append(grid);
  };
  const openDay = async (day) => {
    const sec = el('section', 'iw-day');
    const p = { boxes: [], sec };
    picked.set(day, p);
    sec.append(el('h3', null, `${day} · ${Number(day.slice(-2))}차${day === dash.today ? ' (오늘)' : ''}`), el('p', 'muted', '불러오는 중…'));
    sec.dataset.day = day;
    secs.append(sec);
    [...secs.children].sort((a, b) => (a.dataset.day < b.dataset.day ? -1 : 1)).forEach((s) => secs.append(s));
    await fillDay(day, p, sec);
  };
  const fillDay = async (day, p, sec) => {
    let got;
    try {
      got = await call('iwizard_candidates', { day });
    } catch (e) {
      if (picked.get(day) !== p) return;
      // 12-09: 서버(함수)가 아직 옛 판이어도 오늘은 대시보드가 가진 목록으로(예전 창과 같음).
      // 12-17 점검: 옛 판(모르는 액션 = bad_request·not_found)일 때만 — 끊김·서버 오류는 대시보드 목록으로 덮지 않고 알린 뒤 [다시 불러오기].
      if (day === dash.today && (e.code === 'bad_request' || e.code === 'not_found')) {
        got = { names: [...new Set(dash.submissions.filter((s) => s.state === '완료').map((s) => s.name))], videos: [...new Set(dash.video_done ?? [])] };
      } else {
        const again = button('다시 불러오기', () => {
          sec.lastChild.textContent = '불러오는 중…';
          fillDay(day, p, sec);
        }, 'btn sm');
        sec.lastChild.replaceChildren(`이름을 불러오지 못했습니다 — ${apiErrorText(e, { fallback: '다시 시도하세요' })} `, again);
        return;
      }
    }
    if (picked.get(day) !== p) return; // 그 사이 날을 끔
    sec.lastChild.remove();
    const field = new Set(got.field ?? []);
    nameGroup(sec, p, '조사DB', got.names ?? [], 'survey', (n) => !field.has(n), (n) => (field.has(n) ? '현장' : ''),
      '이 날짜에 조사DB를 제출한 조사자가 없습니다.');
    nameGroup(sec, p, '영상조사DB', got.videos ?? [], 'video', () => false, () => '', '이 날짜에 올린 영상조사DB가 없습니다.');
    sync();
  };
  for (const day of days) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = day;
    box.setAttribute('aria-label', `${day} 요청에 넣기`);
    dayBoxes.push(box);
    box.onchange = () => {
      if (box.checked) openDay(day);
      else {
        picked.get(day)?.sec.remove();
        picked.delete(day);
        sync();
      }
      loadJobs();
    };
    const label = el('label', 'iw-daychip');
    label.append(box, document.createTextNode(day === dash.today ? `${day.slice(5)} 오늘` : day.slice(5)));
    dayRow.append(label);
  }
  body.append(el('h3', null, '날짜'), dayRow, secs);
  send.disabled = true;
  const jobs = el('ul', 'iw-jobs');
  jobs.setAttribute('aria-live', 'polite');
  const jobItem = (j) => {
    const li = el('li', `iw-job iw-${j.status}`, jobText(j));
    if (canCancel(j)) {
      const b = button('취소', async () => {
        b.disabled = true;
        try {
          await call('iwizard_cancel', { id: j.id });
        } catch (e) {
          status.textContent = apiErrorText(e, { fallback: '취소하지 못했습니다' }) + ' — 이미 업로드를 시작했으면 취소할 수 없습니다';
        }
        await loadJobs();
      }, 'btn');
      li.append(' ', b);
    }
    return li;
  };
  // 12-17 점검: 날마다 따로(한 날 실패가 다른 날 목록을 지우지 않게 allSettled) + 번호 — 늦게 온 옛 응답이 새 목록을 덮지 않게.
  let jobsSeq = 0;
  const loadJobs = async () => {
    const seq = ++jobsSeq;
    const ds = picked.size ? [...picked.keys()].sort() : [dash.today]; // 고른 날들(없으면 오늘)
    const got = await Promise.allSettled(ds.map((day) => call('iwizard_jobs', { day })));
    if (seq !== jobsSeq) return;
    const fail = got.find((g) => g.status === 'rejected');
    const list = got.flatMap((g) => (g.status === 'fulfilled' ? g.value ?? [] : [])).sort((a, b) => b.id - a.id);
    const items = list.map((j) => {
      const li = jobItem(j);
      if (ds.length > 1) li.prepend(`${j.day} · `);
      return li;
    });
    if (fail) items.push(el('li', 'muted', `진행 상태를 ${list.length ? '일부 ' : ''}불러오지 못했습니다 — ${apiErrorText(fail.reason, { fallback: '잠시 뒤 다시' })} (10초마다 다시 받습니다)`));
    else if (!items.length) items.push(el('li', 'muted', '고른 날짜 요청이 아직 없습니다'));
    jobs.replaceChildren(...items);
  };
  dayBoxes[0].checked = true; // 오늘은 켜 둔다
  openDay(dash.today);
  loadJobs();
  const timer = setInterval(loadJobs, 10_000);
  body.append(status, el('h3', null, '고른 날짜 요청 진행'), jobs, button('닫기', () => dlg.close()), send);
  dlg.append(body);
  dlg.addEventListener('close', () => {
    clearInterval(timer);
    dlg.remove();
  }, { once: true });
  document.body.append(dlg);
  dlg.showModal();
}

/** 사용자 11-12 「모달창으로 띄워줘」: 받을 것 체크 + 날짜(오늘 기본) 바로 옆 [받기]. [받기]를 누르면 닫고 차례로 받는다. */
export function openDialog(dash) {
  const dlg = el('dialog', 'dlg dl-dialog');
  dlg.setAttribute('aria-label', '내려받기');
  const head = el('div', 'dlg-head');
  head.append(el('h2', null, '내려받기'), button('닫기', () => dlg.close()));
  const body = el('div', 'dlg-body');
  const kinds = el('div', 'dl-kinds');
  kinds.setAttribute('role', 'group');
  kinds.setAttribute('aria-label', '받을 것');
  const date = document.createElement('input');
  const go = button('받기', () => {
    state.day = date.value || null;
    dlg.close();
    run(dash);
  }, 'btn primary');
  const sync = () => {
    go.disabled = state.busy || !KINDS.some(([k]) => state.kinds[k]) || !date.value;
  };
  for (const [k, label] of KINDS) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.id = `dl-${k}`;
    box.checked = state.kinds[k];
    box.addEventListener('change', () => {
      state.kinds[k] = box.checked;
      sync();
    });
    const lab = el('label', null);
    lab.append(box, document.createTextNode(` ${label}`));
    kinds.append(lab);
  }
  const row = el('div', 'dl-row');
  date.type = 'date';
  date.id = 'dl-day';
  date.setAttribute('aria-label', '내려받을 날짜');
  date.max = dash.today;
  date.value = pickedDay(state.day, dash.today);
  date.addEventListener('input', sync);
  row.append(date, go);
  body.append(kinds, row, el('p', 'dl-hint', '조사DB는 오늘 제출에서 고른 조사자 것을 받습니다'));
  dlg.append(head, body);
  dlg.addEventListener('close', () => dlg.remove());
  sync();
  document.body.append(dlg);
  dlg.showModal();
  date.focus();
  return dlg;
}

/** deps는 테스트용. 고른 것을 차례로 받고, 못 받은 것은 마지막에 대화상자 하나로. */
export async function run(dash, deps = {}) {
  if (state.busy) return;
  const d = { call, bytes: callBytes, ranged: callBytesRanged, save: saveFile, note: notice, survey: surveyDownload, picked: surveyPicked, ...deps };
  const day = pickedDay(state.day, dash.today);
  const fails = [];
  state.busy = true;
  const step = (t) => {
    state.msg = t;
    redraw();
  };
  try {
    if (state.kinds.survey) {
      if (d.picked(dash).length === 0) fails.push('조사DB — 오늘 제출에서 조사자를 고르세요');
      else {
        step('조사DB 받는 중');
        await d.survey(dash, {}, day); // 진행·결과·못 받은 파일은 69차 그대로(자기 대화상자)
      }
    }
    if (state.kinds.etc) {
      step('ETC 받는 중');
      try {
        const st = await d.call('etc_merge_status', { day });
        const why = etcMissing(st);
        if (why) fails.push(`ETC — ${why}`);
        else {
          // 119차(사용자 「etc는 당일 날짜_ETC 이렇게」): YYYYMMDD_ETC.zip 안에 YYYYMMDD_ETC/etc.db — 안 파일 이름은 그대로(프로그램이 읽는 이름)
          const data = await d.ranged('etc_merge_get', { day }, st.size);
          const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data);
          const folder = etcFolder(day);
          await d.save(null, `${folder}.zip`, zipStore([{ name: `${folder}/etc.db`, data: bytes }]), 'application/zip');
        }
      } catch (e) {
        fails.push(`ETC — ${apiErrorText(e, { too_large: '병합본이 너무 큽니다', changed: '받는 사이 다시 병합됐습니다 — 다시 받아 주세요', fallback: '받지 못했습니다' })}`);
      }
    }
    if (state.kinds.road) {
      step('공사정보 받는 중');
      try {
        const info = await d.call('road_control_info', { day });
        if (!info) fails.push('공사정보 — 그날 파일이 없습니다(그날 ETC 병합이 끝난 뒤 생깁니다)');
        else await d.save(null, info.name, await d.bytes('road_control_get', { day }), 'application/zip');
      } catch (e) {
        fails.push(`공사정보 — ${apiErrorText(e, { too_large: '파일이 너무 큽니다', fallback: '받지 못했습니다' })}`);
      }
    }
  } finally {
    state.busy = false;
    state.msg = '';
    redraw();
  }
  if (fails.length) await d.note('일부를 받지 못했습니다', `${day} — ${fails.join(' · ')}`, { error: true });
  return fails;
}

/** 테스트용 — 모듈 상태 되돌리기. */
export function resetDownloadMenu(patch = {}) {
  Object.assign(state, { day: null, kinds: { survey: true, etc: true, road: true }, busy: false, msg: '' }, patch);
}
