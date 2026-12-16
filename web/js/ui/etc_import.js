// 32차 [설정] → '이전 ETC 들여오기'(관리자, 사용자 요청 2026-11-07 "업로더 이전 ETC도 들여오게 해줘"). 업로더 이전의 ETC DB는 사람이 Drive에
// 넣었거나 관리자 PC에만 있어 앱 권한(drive.file)으로 러너가 못 본다 → 관리자가 PC 폴더를 고르면 {YYYYMMDD}_{이름}_etc.db를 찾아
// 앱이 ETC/{날짜}_ETC/로 올리고(asset_sessions kind etc_import — 이어 올리기·md5 확인, 같은 이름 앱 파일은 절대 덮지 않음) 올린 날짜들의
// 병합을 한 번에 요청한다(etc_import_merge → 러너가 첫날부터 오름차순으로 누적 사슬, docs/etc-merge.md).
import { el, button } from './dom.js';
import { call } from '../api.js';
import { md5Blob } from '../lib/md5.js';
import { riyadhToday } from '../lib/days.js';
import { apiErrorText } from './errors.js';
import { putFile } from './installer.js';
import { NAME_ALIASES } from './sheet_import.js';

export const ETC_FILE_RE = /^(\d{8})_(.+)_etc\.db$/i;
export const MAX_DAYS_PER_CALL = 120; // supabase/functions/upload-session/etc_merge.ts MAX_IMPORT_DAYS
// 리뷰 m4: etc_import_check는 날마다 Drive 호출 두세 번 — Edge 실행 시간 안에 들게 30일씩
export const CHECK_DAYS_PER_CALL = 30;
const MAX_ETC_BYTES = 200 * 1024 * 1024; // upload_rules.json max_file_bytes
const POLL_MS = 10_000;

const isDay = (d) => {
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
};

/** 고른 폴더의 파일들 → {items: [{file, day, raw, path}], ignored: [경로]}. 이름이 {YYYYMMDD}_{이름}_etc.db(날짜 = 실제 날짜, 오늘까지)인 것만 —
 * 폴더({날짜}_ETC) 안이든 어디든. 나머지는 ignored(대화상자가 접힌 한 줄로). */
export function scanEtcFiles(files, today) {
  const items = [];
  const ignored = [];
  for (const file of files) {
    const path = file.webkitRelativePath || file.name;
    const m = ETC_FILE_RE.exec(file.name);
    const day = m ? `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6)}` : null;
    const raw = m?.[2].trim().normalize('NFC');
    if (!m || !raw || !isDay(day) || day > today || file.size === 0) ignored.push(path);
    else items.push({ file, day, raw, path });
  }
  items.sort((a, b) => a.day.localeCompare(b.day) || a.path.localeCompare(b.path));
  return { items, ignored };
}

/** 파일 이름 속 사람 이름 → {name(올릴 이름에 쓰는 것), how}. 등록 사용자(대소문자 무시) = 'user', 시트 별칭(NAME_ALIASES, 그 사용자가 있을 때) =
 * 'alias', 시트 도시 이름표(23차 placeholder — 지금 화면에 보이는 이름) = 'sheet', 그 밖 = 'unknown'(그대로 — ETC 사본일 뿐이라 막지 않는다). */
export function mapEtcName(raw, users, sheetNames = []) {
  const lower = raw.toLowerCase();
  const user = users.find((u) => u.toLowerCase() === lower);
  if (user) return { name: user, how: 'user' };
  const alias = NAME_ALIASES[raw.toUpperCase()];
  if (alias && users.includes(alias)) return { name: alias, how: 'alias' };
  const sheet = sheetNames.find((n) => n.toLowerCase() === lower);
  if (sheet) return { name: sheet, how: 'sheet' };
  return { name: raw, how: 'unknown' };
}

export const etcTarget = (day, name) => `${day.replaceAll('-', '')}_${name}_etc.db`;

/** items(+md5·name·how) × remote(etc_import_check 응답: {day: {files: [{name, md5}]}}) → 파일마다 state.
 * new = 새로 올림(Drive에 덜 올라간 자리만 있어도), same = 이미 있음(같은 파일), differs = 이미 있음(내용 다름 → 건너뜀, 덮어쓰지 않음),
 * dup = 고른 폴더 안에서 같은 날·같은 이름이 또 있음(앞의 것만), too_big = 200 MB 넘음. */
export function classifyEtc(items, remote) {
  const taken = new Set();
  return items.map((it) => {
    const target = etcTarget(it.day, it.name);
    const key = target.toLowerCase();
    let state;
    if (it.file.size > MAX_ETC_BYTES) state = 'too_big';
    else if (taken.has(key)) state = 'dup';
    else {
      const there = (remote[it.day]?.files ?? []).find((f) => f.name.toLowerCase() === key && f.md5 !== '');
      state = !there ? 'new' : there.md5 === it.md5 ? 'same' : 'differs';
    }
    taken.add(key);
    return { ...it, target, state };
  });
}

const STATE_TEXT = { new: '새로 올림', same: '이미 있음(같은 파일)', differs: '이미 있음(내용 다름 → 건너뜀, 덮어쓰지 않음)', dup: '같은 이름 중복 → 건너뜀', too_big: '200 MB 넘음 → 건너뜀' };
const HOW_TEXT = { user: '', alias: '별칭', sheet: '시트 이름', unknown: '등록 안 된 이름' };

/** 날짜별 행: {day, files, names(표시용), states({state: n}), newCount}. */
export function etcDayRows(plan) {
  const rows = new Map();
  for (const p of plan) {
    const r = rows.get(p.day) ?? { day: p.day, files: 0, names: [], states: {}, newCount: 0 };
    r.files += 1;
    const tag = HOW_TEXT[p.how] ? ` (${p.how === 'alias' ? `${p.raw} → 별칭` : HOW_TEXT[p.how]})` : '';
    r.names.push(`${p.name}${tag}`);
    r.states[p.state] = (r.states[p.state] ?? 0) + 1;
    if (p.state === 'new') r.newCount += 1;
    rows.set(p.day, r);
  }
  return [...rows.values()];
}

export function stateSummary(states) {
  return Object.entries(states).map(([s, n]) => `${STATE_TEXT[s]} ${n}`).join(' · ');
}

/** etc_merge_status 행 → 대화상자 글자. */
export function mergeText(st) {
  const s = st?.status;
  if (s === '대기') return '병합 대기';
  if (s === '병합 중') return '병합 중';
  if (s === '완료') return '완료';
  if (s === '실패') return `실패${st.error ? ` — ${st.error.length > 40 ? `${st.error.slice(0, 40)}…` : st.error}` : ''}`;
  if (s === '없음') return '그날 ETC 없음';
  return '—';
}

/** 병합을 부탁할 날: 이번에 올린 날 + 이미 같은 파일이 있는데 병합이 끝나지(또는 돌고 있지) 않은 날(앞서 끊긴 들여오기). */
export function daysToMerge(plan, uploadedDays, merges) {
  const out = new Set(uploadedDays);
  for (const p of plan) {
    if (p.state === 'same' && !['완료', '대기', '병합 중'].includes(merges[p.day]?.status)) out.add(p.day);
  }
  return [...out].sort();
}

/** 그날 올린 뒤 같은 목록으로 다시 물은 결과 → 그날을 '올린 날'로 칠지. 하나라도 skip이 아니면 Drive 확인 실패(verify).
 * 리뷰 m5: 전부 내용 다름(그 사이 앱이 다른 내용을 올림 — 덮지 않음)이면 우리가 올린 게 없으니 병합을 부탁하지 않는다. */
export function dayUploaded(check) {
  if (!check.every((r) => r.skip)) throw Object.assign(new Error('verify'), { code: 'verify' });
  return check.some((r) => !r.differs);
}

const chunks = (xs, n) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/** dash = main.js current(관리자) — 시트 도시 이름표 이름을 화면에 보이는 것에서 모은다. */
export function openEtcImport(dash = {}) {
  const dlg = el('dialog', 'dlg');
  dlg.setAttribute('aria-labelledby', 'etc-imp-title');
  const title = el('h2', null, '이전 ETC 들여오기');
  title.id = 'etc-imp-title';
  const closeBtn = button('닫기', () => dlg.close());
  const head = el('div', 'dlg-head');
  head.append(title, closeBtn);
  const body = el('div', 'dlg-body');
  dlg.append(head, body);

  const input = el('input');
  input.type = 'file';
  input.id = 'etc-imp-dir';
  input.multiple = true;
  input.webkitdirectory = true;
  input.hidden = true;
  const pickBtn = button('ETC 폴더 고르기', () => input.click());
  const line = el('p', 'imp-line');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const table = el('div', 'etc-imp-table');
  const ignoredBox = el('div');
  const importBtn = button('들여오기', () => run(), 'btn primary');
  importBtn.hidden = true;
  const actions = el('div', 'dlg-actions');
  actions.append(importBtn);
  body.append(
    el('p', 'imp-line', 'PC의 ETC 폴더(또는 Drive에서 내려받은 것)를 고르세요. {날짜}_{이름}_etc.db 파일을 날짜별로 ETC/{날짜}_ETC/ 에 올리고, 올린 날짜부터 차례로 다시 병합합니다. 앱에 이미 있는 같은 이름 파일은 덮어쓰지 않습니다.'),
    pickBtn, input, line, table, ignoredBox, msg, actions,
  );

  let plan = [];
  let merges = {}; // day -> etc_merge_status
  let watch = []; // 병합 진행을 보는 날
  const done = new Set(); // 이번 대화상자에서 올리기·확인까지 끝난 날([이어서 하기]가 건너뜀)
  const uploaded = new Set(); // 그중 우리 파일이 실제로 놓인 날(병합 요청 대상)
  let busy = false;
  let timer = null;
  const setBusy = (v) => {
    busy = v;
    closeBtn.disabled = v;
    pickBtn.disabled = v;
    importBtn.disabled = v;
  };
  dlg.addEventListener('cancel', (e) => busy && e.preventDefault());
  dlg.addEventListener('close', () => {
    clearTimeout(timer);
    dlg.remove();
  });

  function render() {
    const t = el('table');
    const hr = el('tr');
    for (const h of ['날짜', '파일 수', '이름들', '상태', '병합']) hr.append(el('th', null, h));
    const thead = el('thead');
    thead.append(hr);
    const tb = el('tbody');
    for (const r of etcDayRows(plan)) {
      const tr = el('tr');
      tr.dataset.day = r.day;
      tr.append(el('td', null, r.day), el('td', null, String(r.files)), el('td', 'etc-imp-names', r.names.join(', ')),
        el('td', null, stateSummary(r.states)), el('td', 'etc-imp-merge', mergeText(merges[r.day])));
      tb.append(tr);
    }
    t.append(thead, tb);
    table.replaceChildren(t);
  }

  async function poll() {
    clearTimeout(timer);
    if (!watch.length || !dlg.isConnected) return;
    try {
      for (const part of chunks(watch, MAX_DAYS_PER_CALL)) {
        for (const st of await call('etc_merge_statuses', { days: part })) merges[st.day] = st;
      }
      render();
    } catch {
      // 다음 번에 다시
    }
    if (watch.some((d) => ['대기', '병합 중'].includes(merges[d]?.status))) timer = setTimeout(poll, POLL_MS);
  }

  input.addEventListener('change', async () => {
    const picked = Array.from(input.files ?? []);
    input.value = '';
    if (!picked.length) return;
    msg.textContent = '';
    importBtn.hidden = true;
    table.replaceChildren();
    ignoredBox.replaceChildren();
    uploaded.clear();
    done.clear();
    watch = [];
    setBusy(true);
    try {
      const { items, ignored } = scanEtcFiles(picked, riyadhToday());
      if (ignored.length) {
        const det = el('details', 'etc-imp-ignored');
        det.append(el('summary', null, `ETC가 아닌 파일 ${ignored.length}개는 건너뜀`), el('p', 'imp-line', ignored.join(', ')));
        ignoredBox.append(det);
      }
      if (!items.length) {
        line.textContent = '{날짜}_{이름}_etc.db 파일이 없습니다';
        return;
      }
      const { users } = await call('users', {}, { key: 'users' });
      const names = users.map((u) => u.name);
      const sheetNames = [...(dash.daily ?? []).map((d) => d.name), ...(dash.boundaries ?? []).map((b) => b.assignee)].filter(Boolean);
      const total = items.reduce((s, it) => s + it.file.size, 0);
      let done = 0;
      for (const it of items) {
        Object.assign(it, mapEtcName(it.raw, names, sheetNames));
        it.md5 = await md5Blob(it.file, (d) => (line.textContent = `파일 확인 중 ${Math.floor(((done + d) / Math.max(total, 1)) * 100)}%`));
        done += it.file.size;
      }
      const days = [...new Set(items.map((it) => it.day))];
      const remote = {};
      for (const part of chunks(days, CHECK_DAYS_PER_CALL)) Object.assign(remote, await call('etc_import_check', { days: part }));
      merges = Object.fromEntries(days.map((d) => [d, remote[d]?.merge]));
      plan = classifyEtc(items, remote);
      render();
      const n = plan.filter((p) => p.state === 'new').length;
      line.textContent = `${days.length}일 · 파일 ${plan.length}개 — 새로 올릴 것 ${n}개`;
      importBtn.hidden = false;
      importBtn.textContent = '들여오기';
    } catch (e) {
      msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', fallback: '확인하지 못했습니다 — 다시 골라 주세요' });
    } finally {
      setBusy(false);
    }
  });

  // [들여오기] / [이어서 하기]: 날짜마다 올리기 → Drive 확인(같은 목록으로 다시 물어 전부 같은 파일). 끝난 날은 건너뛴다(uploaded).
  async function run() {
    msg.textContent = '';
    setBusy(true);
    try {
      const byDay = new Map();
      for (const p of plan) if (p.state === 'new') byDay.set(p.day, [...(byDay.get(p.day) ?? []), p]);
      for (const [day, list] of byDay) {
        if (done.has(day)) continue;
        const files = list.map((p) => ({ kind: 'etc_import', name: p.target, blob: p.file, md5: p.md5 }));
        const desc = () => files.map((f) => ({ kind: f.kind, name: f.name, size: f.blob.size, md5: f.md5 }));
        const { results } = await call('asset_sessions', { files: desc() });
        for (const [i, r] of results.entries()) {
          if (r.skip) continue; // 그 사이 같은 이름이 생김(조사자 업로드 등) — 확인 단계에서 가른다
          await putFile(files[i], r.url, (frac) => (line.textContent = `${day} · ${files[i].name} 올리는 중 ${Math.floor(frac * 100)}%`));
        }
        const check = (await call('asset_sessions', { files: desc() })).results;
        const ok = dayUploaded(check);
        for (const [i, r] of check.entries()) if (r.differs) list[i].state = 'differs'; // 앱이 그 사이 다른 내용을 올렸다 — 덮지 않았다
        done.add(day);
        if (ok) uploaded.add(day);
        render();
      }
      const days = daysToMerge(plan, uploaded, merges);
      if (!days.length) {
        line.textContent = '새로 올린 파일이 없어 병합을 요청하지 않았습니다';
        importBtn.hidden = true;
        return;
      }
      line.textContent = '병합 요청 중…';
      for (const part of chunks(days, MAX_DAYS_PER_CALL)) await call('etc_import_merge', { days: part });
      for (const d of days) merges[d] = { day: d, status: '대기' };
      watch = days;
      render();
      line.textContent = `${uploaded.size}일치를 올렸습니다 — ${days[0]}부터 ${days.length}일 병합을 요청했습니다`;
      importBtn.hidden = true;
      timer = setTimeout(poll, POLL_MS);
    } catch (e) {
      msg.textContent = apiErrorText(e, {
        forbidden: '관리자만 할 수 있습니다',
        too_large: '200 MB를 넘는 파일은 올릴 수 없습니다',
        verify: 'Drive 확인에 실패했습니다 — [이어서 하기]를 눌러 주세요',
        github_not_configured: 'GitHub 연결이 설정되지 않아 병합을 요청하지 못했습니다',
        dispatch_failed: '병합 요청을 보내지 못했습니다 — [이어서 하기]를 눌러 주세요',
        fallback: '중간에 멈췄습니다 — [이어서 하기]를 눌러 주세요',
      });
      importBtn.textContent = '이어서 하기';
      importBtn.hidden = false;
    } finally {
      setBusy(false);
    }
  }

  document.body.append(dlg);
  dlg.showModal();
}

/** [설정] 칸 — 버튼 하나(대화상자를 따로 연다). */
export function etcImportField(dash) {
  const wrap = el('div', 'field');
  wrap.append(el('label', null, '이전 ETC'), el('p', 'field-note', '업로더를 쓰기 전의 ETC DB를 앱으로 올려 병합에 넣습니다'),
    button('이전 ETC 들여오기', () => openEtcImport(dash)));
  return wrap;
}
