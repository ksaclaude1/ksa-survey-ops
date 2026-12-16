// 37차 영상 조사 현황(사용자 2026-11-07): [현장 완료] 체크된 바운더리 목록(바운더리 현황 표에도 그대로 남음) + 영상 조사 완료(고른 날)
// + 영상 조사자(39차 — 예전 메모 칸 video_note, 짧은 글 30자, 관리자만 입력 — 나머지는 글로만). 영상 조사 완료는 관리자·담당자만(A3-1 — 바운더리 사람 완료와 같은 권한).
// 도시 탭 바운더리 현황 표 밑(main.js). 36차가 도시 탭 배치를 바꾸므로 이 파일 안에만.
// 바운더리 완료(현황 상태 고르기) → 영상 조사 목록에 있고 안 끝났으면 "영상 조사도 완료 처리할까요?"(A2-3). "둘 다"는 두 액션을 차례로 —
// 한쪽이 실패해도 된 쪽은 남기고 실패를 알린다. 알림창(alert/confirm) 없이 화면 안 대화상자.
// 114차(사용자 11-24 「영상 조사 현황에서 영상 조사 완료하면 바운더리 따로 완료처리 추가로 하지 말고 그냥 완료 표시만 해줘」):
// 영상 조사 완료는 묻지 않고 영상 조사만 완료한다(예전 "바운더리도 완료 처리할까요?" 없앰).
import { call } from '../api.js';
import { el, button, fitCols, askDialog, notice } from './dom.js';
import { apiErrorText } from './errors.js';
import { REFRESH_EVENT } from './dashboard.js';
import { saveFile } from './savedir.js';
import { zipStore } from '../lib/zip.js';
import { polygonShpFiles } from '../lib/shpwrite.js';

const RIYADH_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' });

/** timestamptz → 리야드 'YYYY-MM-DD'(없으면 null). */
export function riyadhDay(iso) {
  return iso ? RIYADH_DAY.format(new Date(iso)) : null;
}

const minus7 = (day) => new Date(Date.parse(`${day}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
const md = (day) => (day ? day.slice(5).split('-').map(Number).join('/') : '–');

/** 영상 조사 현황 줄 — 현장 완료되고 지금 담당이 현장 조사자인 바운더리만(38차: 담당이 바뀐 것은 빠진다 — DB 트리거와 같은 뜻), bid 순.
 *  현장 조사자 칸 = 지금 담당자(field_done_by 아님). */
export function videoRows(dash) {
  return (dash.boundaries ?? []).filter((b) => b.field_done && b.assignee_field).map((b) => ({
    // 102차(사용자 「현장 완료일이 바운더리현황에서 같은 바운더리 완료일이랑 같아야」): 완료일이 있으면 그 날(DB 트리거가 둘을 묶는다)
    bid: b.bid, assignee: b.assignee, field_day: b.end_date ?? riyadhDay(b.field_done_at), status: b.status,
    video_done: !!b.video_done, video_day: b.video_done_at ?? null,
    note: b.video_note ?? '', note_meta: b.video_note ? [b.video_note_by, md(riyadhDay(b.video_note_at))].filter(Boolean).join(' · ') : null,
  }));
}

/** 157차(사용자 「영상 조사 완료 바운더리 위 쪽에 텍스트 옆에 완료율 프로그레스바」): 영상 조사 완료 수 / 현황 줄 수. */
export function videoProgress(rows) {
  const done = rows.filter((r) => r.video_done).length;
  return { done, total: rows.length, pct: rows.length ? Math.round((100 * done) / rows.length) : 0 };
}

/** 40차: 영상 조사자 칸 툴팁 — 누가·언제 넣었나('김봉근 · 11/7 입력'). 예전엔 칸 밑 작은 줄. */
export const noteTitle = (r) => `${r.note_meta} 입력`;

/** 바운더리 완료(사람) 권한 = 현황 상태 고르기와 같음: 관리자 또는 담당 조사자. */
export const canCompleteBoundary = (dash, b) => !!(dash.me?.is_admin || (dash.me?.is_surveyor && b.assignee === dash.me?.name));
/** 39차 A3-1(사용자 "입력할 수 있는 사람은 관리자만"): 영상 조사자 칸 입력 = 관리자만(Edge도 403). 나머지는 글로만 본다.
 *  영상 조사 완료는 canCompleteBoundary(37차 A3-1). */
export const canVideoSurveyor = (dash) => !!dash.me?.is_admin;

/** 바운더리를 완료로 고르면: 'boundary'(영상 조사 목록 밖이거나 이미 영상 조사 완료 — 묻지 않음) · 'ask'. */
export function boundaryCompletePlan(dash, b) {
  return !b.field_done || b.video_done ? 'boundary' : 'ask';
}

/** 둘 중 하나를 묻는 화면 안 대화상자 → 'both' | 'one' | null(닫음 = 둘 다 안 함). */
export const askBoth = (question, bothLabel, oneLabel) => askDialog(question, [[bothLabel, 'both', 'btn primary'], [oneLabel, 'one', 'btn']]);

/** 38차 [삭제] 확인 → 'remove' | null([취소]·닫기). */
export const askRemove = (question, text) => askDialog(question, [['빼기', 'remove', 'btn danger'], ['취소', null, 'btn']], text, 'ask-remove');

/** 실패 문구(한 쪽). */
const failText = (what, e) => `${what}는 못 했습니다 — ${apiErrorText(e, { forbidden: '권한이 없습니다', bad_request: '날짜·상태를 다시 확인해 주세요' })}`;

/** 영상 조사 완료(묻지 않음 — 바운더리 상태는 안 건드림, 114차). 고른 날 day. 반환 = 실패 안내 줄(없으면 null). 받은 행은 onRow로. */
export async function completeVideo(dash, b, day, { api = call, onRow = () => {} } = {}) {
  try {
    onRow(await api('set_video_done', { city_id: dash.city_id, bid: b.bid, done: true, day }, { key: `video_done:${b.bid}` }));
  } catch (e) {
    return failText('영상 조사 완료', e);
  }
  return null;
}

/**
 * 바운더리 완료 뒤(현황 상태 고르기) 영상 조사도 — list.js가 부른다. 먼저 물어(saveBoundary 전에) 'cancel'이면 아무것도 안 한다.
 * 반환 = { go: 바운더리 저장 여부, after: 저장이 끝난 뒤 부를 함수(영상 조사 완료 → 안내 줄 또는 null) }.
 */
export async function planBoundaryComplete(dash, b, { ask = askBoth, api = call } = {}) {
  const plan = boundaryCompletePlan(dash, b);
  if (plan === 'boundary') return { go: true, after: async () => null };
  const a = await ask('영상 조사도 완료 처리할까요?', '둘 다 완료', '바운더리만 완료');
  if (!a) return { go: false, after: async () => null };
  if (a === 'one') return { go: true, after: async () => null };
  return {
    go: true,
    after: async (onRow = () => {}) => {
      try {
        onRow(await api('set_video_done', { city_id: dash.city_id, bid: b.bid, done: true }, { key: `video_done:${b.bid}` }));
        return null;
      } catch (e) {
        return `바운더리는 완료했습니다 · ${failText('영상 조사 완료', e)}`;
      }
    },
  };
}

/** 38차 영상 조사 현황에서 빼기(관리자·담당자 — canCompleteBoundary). 묻고 [빼기]면 video_remove. 반환 = 실패 안내 줄 또는 null. */
export async function removeVideo(dash, b, { ask = askRemove, api = call, onRow = () => {} } = {}) {
  if ((await ask('영상 조사 현황에서 뺄까요?', '영상 조사자와 영상 조사 완료 기록도 지워집니다.')) !== 'remove') return null;
  try {
    onRow(await api('video_remove', { city_id: dash.city_id, bid: b.bid }, { key: `video_remove:${b.bid}` }));
  } catch (e) {
    return failText('빼기', e);
  }
  return null;
}

// ---- 화면 ----
export const VIDEO_CHANGED = 'video:changed'; // list.js가 듣고 현황 표를 다시 그린다(list.js가 이 파일을 불러 반대로는 못 부른다)
const drafts = new Map(); // `${city}|${bid}` → 저장 전 영상 조사자(60초 새로고침에도 남게)
// 39차: 실패 안내는 칸 밑 작은 줄이 아니라 대화상자(사용자 "작은 글씨 말고 모달창으로").
const failNotice = (msg) => msg && notice('하지 못했습니다', msg, { error: true });
export const MAX_VIDEO_SURVEYOR = 30; // field.ts와 같음
const busy = new Set();

function mergeRow(dash, row) {
  const i = dash.boundaries.findIndex((x) => x.bid === row?.bid);
  if (i >= 0) dash.boundaries[i] = row;
}

let mounted = null; // 마지막으로 그린 자리 — 현황 표(list.js)가 [현장 완료]·상태를 바꾼 뒤 다시 그리게

/** 현황 표가 행을 바꾼 뒤(같은 dash) 영상 조사 현황만 다시. */
export function rerenderVideo() {
  if (mounted?.target.isConnected) renderVideo(mounted.target, mounted.dash);
}

// 칸 최소 폭(px) — 39차 순서: 바운더리·영상 조사자(짧은 입력 + [저장])·현장 조사자·현장 완료일·상태·영상 조사(날짜 + [영상 조사 완료] + [삭제] 한 줄).
// 현황 표처럼 카드를 채우고 남는 폭은 비율대로(fitCols), 좁으면 카드 안 가로 스크롤.
export const VIDEO_COLS = [120, 220, 112, 96, 96, 344]; // 합 988

/** target에 영상 조사 현황 카드를 그린다(현장 완료된 바운더리가 없으면 빈 상태 한 줄). */
/** 138차(사용자 11-25 「영상 조사 현황 … 바운더리 이름을 눌러서 해당 바운더리 shp을 다운」): 폴리곤이 있으면 이름 = 버튼 → {bid}.zip
 * (bid.shp·shx·dbf·prj·cpg, 폴리곤 한 개). 폴리곤이 없으면(메인 링크 묶음) 글자만. 행 클릭으로 번지지 않게 막는다. */
export function bidCell(b, { save = saveFile, note = notice } = {}) {
  const td = el('td', 'bid');
  if (!b.polygon?.some((r) => r?.length > 2)) {
    td.append(b.bid);
    return td;
  }
  const btn = button(b.bid, async (e) => {
    e.stopPropagation();
    btn.disabled = true;
    try {
      await save(null, `${b.bid}.zip`, zipStore(polygonShpFiles(b.bid, b.polygon, b.length_m)), 'application/zip');
    } catch {
      await note('내려받지 못했습니다', `${b.bid} SHP를 만들지 못했습니다 — 다시 눌러 주세요`, { error: true });
    } finally {
      btn.disabled = false;
    }
  }, 'bid-dl');
  btn.setAttribute('aria-label', `${b.bid} SHP 내려받기`);
  btn.title = '누르면 이 바운더리 SHP(zip)를 내려받습니다';
  td.append(btn);
  return td;
}

/** 182차(사용자 12-06): [시트에서 다시 읽기](관리자) — 영상조사DB 업로드를 기다리지 않고 영상조사 관리시트를 지금 반영. 화면 새로고침은 api.js(WRITE_ACTIONS)가. */
export function sheetSyncButton(dash, { run = call, note = notice } = {}) {
  const btn = button('시트에서 다시 읽기', async () => {
    btn.disabled = true;
    try {
      const r = await run('city_video_sheet_sync', { city_id: dash.city_id }, { key: 'city_video_sheet_sync' });
      if (r?.error) await note('시트를 읽지 못했습니다', r.error, { error: true });
      else await note('시트 반영', r?.applied ? `영상 조사 완료 ${r.applied}개를 새로 반영했습니다` : '새로 반영할 바운더리가 없습니다');
    } catch (e) {
      const msg = e?.code === 'no_video_sheet' ? '[도시 설정]에 영상조사 시트 주소를 먼저 넣어 주세요' : apiErrorText(e);
      await note('시트를 읽지 못했습니다', msg, { error: true });
    } finally {
      btn.disabled = false;
    }
  }, 'btn sm');
  btn.title = '영상조사 관리시트의 「완료」 줄을 지금 영상 조사 현황에 반영합니다(평소엔 영상조사DB 업로드가 끝날 때마다 자동)';
  return btn;
}

export function renderVideo(target, dash) {
  mounted = { target, dash };
  const k = (bid) => `${dash.city_id}|${bid}`;
  const rerender = () => {
    if (target.isConnected) renderVideo(target, dash);
    // 현황 표도 받은 행으로 바로(38차: [삭제] 뒤 비고 체크) — 새로고침은 dash가 이미 같은 값이라 표를 다시 안 그릴 수 있다
    document.dispatchEvent(new CustomEvent(VIDEO_CHANGED));
    document.dispatchEvent(new CustomEvent(REFRESH_EVENT)); // 현황 표·KPI도 새 값으로
  };
  const rows = videoRows(dash);
  const section = el('section', 'card video-survey');
  const head = el('div', 'card-head');
  head.append(el('h2', null, `영상 조사 현황 (${rows.length})`));
  if (rows.length) {
    const p = videoProgress(rows);
    const bar = el('span', 'video-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', '영상 조사 완료율');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(p.pct));
    const fill = el('i');
    fill.style.width = `${p.pct}%`;
    bar.append(fill);
    const wrap = el('span', 'video-progress');
    wrap.append(bar, el('span', 'video-pct', `완료 ${p.done}/${p.total} · ${p.pct}%`));
    head.append(wrap);
  }
  if (canVideoSurveyor(dash)) head.append(sheetSyncButton(dash));
  section.append(head);
  if (!rows.length) {
    section.append(el('p', 'lab video-empty', '현장 완료된 바운더리가 없습니다'));
    target.replaceChildren(section);
    return;
  }
  const scroll = el('div', 'scroll');
  const table = el('table', 'video-table');
  fitCols(table, VIDEO_COLS);
  const tr0 = el('tr');
  for (const t of ['바운더리', '영상 조사자', '현장 조사자', '현장 완료일', '상태', '영상 조사 완료일']) tr0.append(el('th', null, t));
  const thead = el('thead');
  thead.append(tr0);
  const tbody = el('tbody');
  for (const r of rows) {
    const b = dash.boundaries.find((x) => x.bid === r.bid);
    const tr = el('tr');
    tr.dataset.bid = r.bid;
    // 39차 A3-2: 바운더리 → 영상 조사자 → 현장 조사자 → 현장 완료일 → 상태 → 영상 조사
    const nTd = el('td', 'video-note');
    if (canVideoSurveyor(dash)) {
      const input = document.createElement('input'); // 39차: 짧은 한 줄(영상 조사자 이름)
      input.type = 'text';
      input.id = `video-note-${r.bid}`;
      input.maxLength = MAX_VIDEO_SURVEYOR;
      input.autocomplete = 'off';
      input.setAttribute('aria-label', `${r.bid} 영상 조사자`);
      input.value = drafts.get(k(r.bid)) ?? r.note;
      input.addEventListener('input', () => drafts.set(k(r.bid), input.value));
      const save = button('저장', async () => {
        save.disabled = true;
        let fail = null;
        try {
          mergeRow(dash, await call('set_video_note', { city_id: dash.city_id, bid: r.bid, note: input.value.trim() }, { key: `video_note:${r.bid}` }));
          drafts.delete(k(r.bid));
        } catch (e) {
          fail = failText('영상 조사자 저장', e);
        }
        rerender();
        failNotice(fail);
      }, 'btn sm');
      save.setAttribute('aria-label', `${r.bid} 영상 조사자 저장`);
      const edit = el('div', 'video-note-edit'); // 입력 옆 [저장]
      edit.append(input, save);
      nTd.append(edit);
      if (r.note_meta) input.title = noteTitle(r); // 40차: 입력 밑 '이름 · 날짜' 줄 대신 툴팁(+ 접근 가능한 설명)
    } else {
      const text = el('div', 'video-note-text', r.note || '–');
      if (r.note_meta) text.title = noteTitle(r);
      nTd.append(text);
    }
    tr.append(bidCell(b ?? r), nTd, el('td', null, r.assignee ?? '미배정'), el('td', null, md(r.field_day)), el('td', null, r.status));

    const vTd = el('td', 'video-done');
    const acts = el('div', 'video-acts'); // 날짜·[영상 조사 완료]·[삭제] 한 줄
    vTd.append(acts);
    if (r.video_done) {
      acts.append(el('span', 'status-pill status-done', `완료 · ${md(r.video_day)}`));
      if (canCompleteBoundary(dash, b)) {
        const undo = button('되돌리기', async () => {
          busy.add(k(r.bid));
          renderVideo(target, dash);
          let fail = null;
          try {
            mergeRow(dash, await call('set_video_done', { city_id: dash.city_id, bid: r.bid, done: false }, { key: `video_done:${r.bid}` }));
          } catch (e) {
            fail = failText('되돌리기', e);
          }
          busy.delete(k(r.bid));
          rerender();
          failNotice(fail);
        }, 'link-btn');
        undo.disabled = busy.has(k(r.bid));
        acts.append(undo);
      }
    } else if (canCompleteBoundary(dash, b)) {
      const date = document.createElement('input');
      date.type = 'date';
      date.id = `video-day-${r.bid}`;
      date.className = 'row-date';
      date.max = dash.today;
      date.min = minus7(dash.today); // 리뷰 M4: 서버와 같은 범위(오늘−7 ~ 오늘) — 둘 다 완료가 반만 되지 않게
      // 102차(사용자 「영상 조사를 영상 조사 완료일로 바꾸고 날짜 값은 비워놔줘」): 빈 칸 — 날짜를 골라야 [영상 조사 완료]가 눌린다
      date.setAttribute('aria-label', `${r.bid} 영상 조사 완료일`);
      const go = button('영상 조사 완료', async () => {
        busy.add(k(r.bid));
        renderVideo(target, dash);
        const msg = await completeVideo(dash, b, date.value, { onRow: (row) => mergeRow(dash, row) });
        busy.delete(k(r.bid));
        rerender();
        failNotice(msg);
      }, 'btn sm primary');
      go.disabled = busy.has(k(r.bid)) || !date.value;
      date.addEventListener('input', () => (go.disabled = busy.has(k(r.bid)) || !date.value));
      acts.append(date, go);
    } else acts.append(el('span', 'status-pill status-planned', '미완료'));
    if (canCompleteBoundary(dash, b)) {
      // 38차 [삭제] — 영상 조사 완료와 같은 권한. 화면 안 확인(알림창 없음) 뒤 video_remove — 행이 빠지고 비고 체크도 풀린다.
      const del = button('삭제', async () => {
        busy.add(k(r.bid));
        renderVideo(target, dash);
        const msg = await removeVideo(dash, b, { onRow: (row) => mergeRow(dash, row) });
        if (!msg) drafts.delete(k(r.bid));
        busy.delete(k(r.bid));
        rerender();
        failNotice(msg);
      }, 'btn sm danger video-del');
      del.setAttribute('aria-label', `${r.bid} 영상 조사 현황에서 빼기`);
      del.disabled = busy.has(k(r.bid));
      acts.append(del);
    }
    tr.append(vTd);

    tbody.append(tr);
  }
  table.append(thead, tbody);
  scroll.append(table);
  section.append(scroll);
  target.replaceChildren(section);
}
