// 9차 업로더 설치. (1) 조사자가 [조사DB 올리기]/[조사DB 수정]을 누르면 먼저 exe(127.0.0.1)에 ping — 답하면 exe 화면을
// 열고, 안 답하면 그 자리에 설치 안내 패널(내려받기·설치 순서·다시 확인). (2) 관리자 [설정]의 [업로더 exe 올리기] —
// KSA_Uploader_vNN.exe(55차, 옛 KSA_Uploader.exe도)(+ .sha256)를 asset_sessions(kind 'installer') + asset_chunk 조각으로 Drive 설치 폴더에.
import { el, button, askDialog, notice } from './dom.js';
import { call, callBytes, sendChunk } from '../api.js';
import { EXE_URL, UPLOAD_CHUNK_BYTES, UPLOAD_RETRY_MS } from '../config.js';
import { md5Hex, md5Blob } from '../lib/md5.js';
import { apiErrorText } from './errors.js';
import { saveFile } from './savedir.js';

export const EXE_NAME = 'KSA_Uploader.exe'; // 옛 고정 이름(v22까지)
// 55차: 이름에 판 번호(KSA_Uploader_v23.exe). 서버 actions/assets.ts INSTALLER_RE와 같은 모양.
const EXE_RE = /^KSA_Uploader(?:_v([1-9]\d{0,5}))?\.exe$/i;
/** 받아 저장·안내할 exe 이름 — 서버 installer_info가 준 이름(모양이 맞을 때만), 모르면 옛 고정 이름. */
export const exeNameOf = (info) => (typeof info?.name === 'string' && EXE_RE.test(info.name) ? info.name : EXE_NAME);
// 4초: Chrome·Edge의 '로컬 네트워크 접근' 허용 질문이 떠 있는 동안 fetch가 기다린다 — 너무 짧으면 떠 있는 exe를 '없음'으로 본다.
const PING_MS = 4000;
export const MAX_INSTALLER_BYTES = 50 * 1024 * 1024; // 서버 assets.ts와 같은 값

export const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** exe ping 답({app, version?} — 53차부터 version) 또는 null(연결 거부·시간 초과·CORS 거절(옛 exe)·다른 프로그램). */
export async function pingInfo(fetchFn = fetch, ms = PING_MS) {
  try {
    const res = await fetchFn(`${EXE_URL}api/ping`, { cache: 'no-store', signal: AbortSignal.timeout(ms) });
    const body = res.ok ? await res.json() : null;
    return body?.app === 'ksa-uploader' ? body : null;
  } catch {
    return null;
  }
}

/** exe가 떠 있으면 true. */
export async function pingExe(fetchFn = fetch, ms = PING_MS) {
  return (await pingInfo(fetchFn, ms)) !== null;
}

// ---- 조사자 패널: 상태는 모듈에 둔다 — 대시보드가 60초마다 통째로 다시 그려도 열린 패널·내려받기 상태가 남게 ----
// panel: 패널을 보이나 · checking: ping 중 · info: undefined(아직)/null(관리자가 안 올림)/{name,size,...}/'error'
// dl: idle|busy|done|error · msg: 패널 맨 아래 한 줄 · lna: 로컬 네트워크 접근 권한(granted|prompt|denied|null=모름)
// blocked: exe는 답했는데 새 탭이 팝업 차단으로 안 열림 → 패널을 열어 둔 채 직접 링크를 보인다
export const INITIAL = Object.freeze({ panel: false, checking: false, info: undefined, dl: 'idle', msg: '', lna: null, blocked: false });

/** 순수 상태 전이(테스트 대상). 'alive'면 호출 쪽이 exe 화면을 연다. */
export function installerStep(s, ev) {
  switch (ev.type) {
    case 'check':
      return { ...s, checking: true, msg: '' };
    case 'alive':
      return { ...INITIAL };
    case 'blocked':
      return { ...s, checking: false, panel: true, blocked: true, msg: '' };
    case 'lna':
      return { ...s, lna: ev.lna };
    case 'dead':
      return { ...s, checking: false, panel: true, msg: s.panel ? '아직 업로더가 응답하지 않습니다 — 실행했는지 확인해 주세요' : '' };
    case 'info':
      return { ...s, info: ev.info };
    case 'dl_start':
      return { ...s, dl: 'busy', msg: '' };
    case 'dl_done':
      return { ...s, dl: 'done', msg: '' };
    case 'dl_error':
      return { ...s, dl: 'error', msg: ev.msg };
    case 'close':
      return { ...INITIAL };
    default:
      return s;
  }
}

let state = INITIAL;
let panelEl = null;

/** 로그아웃·토큰 만료 때(main.js login) — 다음 사람에게 앞 사람의 패널·내려받기 상태가 남지 않게. */
export function resetInstaller() {
  state = INITIAL;
  syncDialog();
}

/** Chrome·Edge의 로컬 네트워크 접근 권한 — 이름을 모르는 브라우저면 null. */
async function lnaPermission() {
  try {
    return (await navigator.permissions.query({ name: 'local-network-access' })).state;
  } catch {
    return null;
  }
}

// 안내는 버튼 밑이 아니라 가운데 대화상자(<dialog>)로 띄운다 — 카드 안에 끼우면 줄 배치가 깨졌다(사용자 2026-11-05).
// 대화상자는 body에 하나만 두어 60초 대시보드 다시 그리기와 무관하게 남는다.
let dlg = null;

function syncDialog() {
  if (!state.panel) {
    if (dlg) {
      dlg.replaceChildren(); // 닫힌 창에 앞 사람의 안내가 남지 않게
      if (dlg.open) dlg.close();
    }
    return;
  }
  if (!dlg) {
    dlg = el('dialog', 'dlg installer-dlg');
    dlg.setAttribute('aria-label', '업로더 설치 안내');
    dlg.addEventListener('close', () => {
      if (state.panel) dispatch({ type: 'close' }); // Esc로 닫아도 상태를 맞춘다
    });
    document.body.append(dlg);
  }
  const head = el('div', 'dlg-head');
  head.append(el('h2', null, 'KSA 업로더')); // [닫기]는 안내 안에 이미 있다
  const body = el('div', 'dlg-body');
  body.append(renderPanel());
  dlg.replaceChildren(head, body);
  if (!dlg.open) dlg.showModal();
}

function dispatch(ev) {
  state = installerStep(state, ev);
  syncDialog();
}

// 업로더 화면은 새 탭이 아니라 화면 가운데 적당한 크기의 팝업 창(사용자 2026-11-07). 이름 붙은 창이라 다시 누르면 같은 창을 쓴다.
const POPUP_W = 520;
const POPUP_H = 720;

/** window.open 셋째 인자 — 브라우저 창 가운데, 화면보다 크지 않게. */
export function exePopupFeatures(scr = globalThis.screen ?? {}, win = globalThis) {
  const availW = scr.availWidth || 1280;
  const availH = scr.availHeight || 800;
  const w = Math.min(POPUP_W, availW - 40);
  const h = Math.min(POPUP_H, availH - 60);
  const left = Math.max(0, Math.round((win.screenX ?? 0) + ((win.outerWidth || availW) - w) / 2));
  const top = Math.max(0, Math.round((win.screenY ?? 0) + ((win.outerHeight || availH) - h) / 2));
  return `popup=yes,width=${w},height=${h},left=${left},top=${top}`;
}

/** 업로더 팝업 열기 — 막히면 null(호출한 쪽이 새 탭 링크로 대신). opener는 열고 나서 끊는다. */
export function openExeWindow(url = EXE_URL) {
  const w = window.open(url, 'ksa-uploader', exePopupFeatures());
  if (w) w.opener = null;
  return w;
}

/** <a href=EXE_URL target=_blank>를 누르면 팝업으로 — 팝업이 막혔을 때만 원래대로 새 탭. */
export function popupLink(a) {
  a.addEventListener('click', (e) => {
    if (openExeWindow(a.href)) e.preventDefault();
  });
  return a;
}

/** [조사DB 올리기]/[조사DB 수정] 누름 — 링크 이동을 막고 ping부터. */
export async function openUploader(e) {
  e?.preventDefault();
  if (state.checking) return;
  dispatch({ type: 'check' });
  if (await pingExe()) {
    // 'noopener'를 주면 성공해도 null이라 차단 여부를 모른다 — opener는 openExeWindow가 열고 나서 끊는다.
    if (openExeWindow()) dispatch({ type: 'alive' });
    else dispatch({ type: 'blocked' });
    return;
  }
  dispatch({ type: 'dead' });
  dispatch({ type: 'lna', lna: await lnaPermission() });
  if (state.info === undefined || state.info === 'error') {
    try {
      dispatch({ type: 'info', info: await call('installer_info') });
    } catch {
      dispatch({ type: 'info', info: 'error' });
    }
  }
}

/** info에 sha256이 있으면 받은 바이트와 같아야 한다(없으면 확인 못 함 → 통과). */
export async function shaMatches(info, buf) {
  return !info?.sha256 || (await sha256Hex(buf)) === info.sha256;
}

/** exe를 받아 sha256을 맞춰 보고 저장(이름 = installer_info의 이름, 55차). 안 맞으면(패널을 연 뒤 관리자가 exe를 바꿨을 수 있다)
 * 정보를 다시 받아(onInfo) 한 번 더. */
export async function fetchInstaller(info, onInfo = () => {}, { getBytes = callBytes, getInfo = call, save = saveFile } = {}) {
  let buf = await getBytes('installer_get', {}, { timeout: 300_000 });
  if (!(await shaMatches(info, buf))) {
    info = await getInfo('installer_info');
    onInfo(info);
    buf = await getBytes('installer_get', {}, { timeout: 300_000 });
    if (!(await shaMatches(info, buf))) throw Object.assign(new Error('sha'), { code: 'sha_mismatch' });
  }
  await save(null, exeNameOf(info), buf, 'application/octet-stream');
}

const dlErrorText = (err) =>
  apiErrorText(err, {
    not_found: '관리자가 아직 업로더를 올리지 않았습니다',
    sha_mismatch: '받은 파일이 올린 파일과 다릅니다 — 다시 눌러 주세요',
    fallback: '내려받지 못했습니다 — 다시 눌러 주세요',
  });

async function download() {
  if (state.dl === 'busy') return;
  dispatch({ type: 'dl_start' });
  try {
    await fetchInstaller(state.info, (info) => dispatch({ type: 'info', info }));
    dispatch({ type: 'dl_done' });
  } catch (err) {
    dispatch({ type: 'dl_error', msg: dlErrorText(err) });
  }
}

// ---- 53차(사용자 "새로운 exe 파일이 업로드 되면 그거 다운 받으라고 팝업창에 다운로드 버튼"): 들어올 때 설치된 업로더가 서버 판보다
// 낮으면 안내 대화상자 [내려받기]·[나중에]. exe가 안 떠 있으면 조르지 않는다. 사람·판마다 하루 한 번(이 브라우저).
const verNum = (v) => (Number.isInteger(v) ? v : typeof v === 'string' && /^v?\d{1,6}$/.test(v) ? Number(v.replace('v', '')) : null);

/** 안내할 서버 판 번호 또는 null. ping = pingInfo 답(null = 안 떠 있음), info = installer_info. ping에 version이 없으면 v22 이전 exe. */
export function updateOfferVersion(ping, info) {
  const latest = verNum(info?.version);
  if (!ping || latest == null) return null;
  const mine = verNum(ping.version);
  return mine == null || mine < latest ? latest : null;
}

const OFFER_KEY = 'ksa_update_offer';
const readOffers = (ls) => {
  try {
    const o = JSON.parse(ls.getItem(OFFER_KEY) ?? '{}');
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};
  }
};
/** 이 사람에게 이 판을 오늘 이미 보였나. 저장소가 막혀 있으면 false(보인다). */
export function offerSeen(who, version, day, ls = globalThis.localStorage) {
  const r = readOffers(ls)[who];
  return r?.v === version && r?.day === day;
}
export function markOffered(who, version, day, ls = globalThis.localStorage) {
  try {
    ls.setItem(OFFER_KEY, JSON.stringify({ ...readOffers(ls), [who]: { v: version, day } }));
  } catch {}
}

/** 업로더 창의 [내려받기]가 연 주소(?uploader=update)면 true — 하루 한 번을 건너뛰고 ping 없이 바로 안내. 한 번 쓰면 주소에서 뺀다. */
function takeForce() {
  const q = new URLSearchParams(location.search);
  if (q.get('uploader') !== 'update') return false;
  q.delete('uploader');
  const rest = q.toString();
  history.replaceState(history.state, '', location.pathname + (rest ? `?${rest}` : '') + location.hash);
  return true;
}

let offerBusy = false;
/** main.js가 화면을 그린 뒤(기다리지 않음). who = 로그인한 이름, day = 오늘(YYYY-MM-DD). */
export async function checkUploaderUpdate(who, day) {
  if (offerBusy || !who) return;
  offerBusy = true;
  try {
    const force = takeForce();
    // 로컬 네트워크 접근을 아직 안 물었으면 ping이 브라우저 질문을 띄운다 — 들어올 때마다 묻지 않게 허용됐거나 모를 때만
    const lna = force ? null : await lnaPermission();
    if (lna === 'prompt' || lna === 'denied') return;
    const ping = force ? { app: 'ksa-uploader' } : await pingInfo();
    if (!ping) return;
    const info = await call('installer_info').catch(() => null);
    const v = updateOfferVersion(ping, info);
    if (v == null || (!force && offerSeen(who, v, day))) return;
    markOffered(who, v, day);
    const pick = await askDialog(`새 업로더(v${v})가 있습니다 — 내려받아 설치해 주세요`, [['내려받기', 'dl', 'btn primary'], ['나중에', null, 'btn']],
      [`내려받은 ${exeNameOf(info)}로 지금 업로더를 바꿔 주세요.`, 'v20 이후 업로더는 다시 시작하면 스스로 새 판으로 바뀝니다.'], 'update-offer', 'dl');
    if (pick !== 'dl') return;
    try {
      await fetchInstaller(info);
    } catch (err) {
      notice('내려받지 못했습니다', dlErrorText(err), { error: true });
    }
  } finally {
    offerBusy = false;
  }
}

function downloadPart() {
  const { info, dl } = state;
  if (info === undefined) return el('p', 'field-note', '업로더 정보를 확인하는 중…');
  if (info === null) return el('p', 'field-note err', '관리자가 아직 업로더를 올리지 않았습니다');
  const label = dl === 'busy' ? '내려받는 중…' : '업로더 내려받기';
  const btn = button(label, download, 'btn primary');
  btn.disabled = dl === 'busy';
  const row = el('div', 'survey-upload');
  row.append(btn);
  if (info !== 'error') row.append(el('span', 'lab', `${exeNameOf(info)} · ${mb(info.size)}`));
  if (dl === 'done') row.append(el('span', 'lab', '내려받기를 시작했습니다 — 브라우저 다운로드 목록을 확인하세요'));
  return row;
}

/** 로컬 네트워크 접근 권한에 맞춘 한 줄(I1). 차단돼 있으면 exe가 떠 있어도 확인이 늘 실패한다. */
export function lnaHint(lna) {
  if (lna === 'denied') {
    return "이 사이트의 '로컬 네트워크 접근'이 차단돼 있습니다 — 주소창 왼쪽 자물쇠 → 사이트 설정 → 로컬 네트워크 액세스 → [허용] 뒤 [다시 확인]";
  }
  return "브라우저가 '로컬 네트워크 접근'(이 기기의 다른 앱 접근)을 물으면 [허용]을 누른 뒤 [이미 설치했어요 — 다시 확인]";
}

/** 설치 안내 패널(state.panel일 때) — 없으면 빈 자리표시 하나(나중에 dispatch가 바꿔 끼운다). */
function renderPanel() {
  if (!state.panel) {
    panelEl = el('div', 'installer-panel');
    panelEl.hidden = true;
    return panelEl;
  }
  const p = el('div', 'installer-panel');
  p.setAttribute('role', 'region');
  p.setAttribute('aria-label', '업로더 설치 안내');
  if (state.blocked) {
    // exe는 떠 있는데 브라우저가 새 탭을 막았다 — 직접 링크(사용자 클릭이라 막히지 않는다).
    const open = el('a', 'btn primary', '업로더 화면 열기');
    open.href = EXE_URL;
    open.target = '_blank';
    open.rel = 'noopener';
    popupLink(open);
    open.addEventListener('click', () => dispatch({ type: 'close' }));
    const row = el('div', 'survey-upload');
    row.append(open, button('닫기', () => dispatch({ type: 'close' })));
    p.append(el('p', 'installer-title', '업로더가 실행 중입니다 — 브라우저가 새 탭을 막았습니다. [업로더 화면 열기]를 눌러 주세요.'), row);
    panelEl = p;
    return p;
  }
  p.append(el('p', 'installer-title', 'KSA 업로더가 실행 중이 아니거나 설치되어 있지 않습니다.'));
  p.append(el('p', state.lna === 'denied' ? 'field-note err' : 'field-note', lnaHint(state.lna)));
  p.append(downloadPart());

  const steps = el('ol', 'installer-steps');
  for (const t of [
    "브라우저가 '흔하지 않은 파일'·'확인할 수 없음'이라고 하면 다운로드 목록에서 [유지](또는 '…' → [보관])",
    `내려받은 ${exeNameOf(state.info)}를 바탕화면(또는 C:\\KSA)에 두고 더블클릭`,
    'Windows 보호 창이 뜨면 [추가 정보] → [실행]',
    '한 번 실행하면 PC를 켤 때 자동으로 시작됩니다',
    '설치된 업로더는 새 버전이 나오면 스스로 바꿉니다', // 43차: 내려받기는 처음 설치 때만
  ]) steps.append(el('li', null, t));

  const again = button(state.checking ? '확인 중…' : '이미 설치했어요 — 다시 확인', openUploader);
  again.disabled = state.checking;
  const direct = el('a', 'btn', '그래도 업로더 화면 열기');
  direct.href = EXE_URL;
  direct.target = '_blank';
  direct.rel = 'noopener';
  popupLink(direct);
  const row = el('div', 'survey-upload');
  row.append(again, direct, button('닫기', () => dispatch({ type: 'close' })));

  const msg = el('p', 'dlg-msg', state.msg);
  msg.setAttribute('role', 'alert');
  p.append(steps, row, msg);
  panelEl = p;
  return p;
}

/** 대시보드의 [조사DB 올리기]/[조사DB 수정] 링크에 ping을 건다. 안내는 대화상자로 뜨므로 카드에는 빈 자리만 돌려준다. */
export function uploaderGate(link) {
  link.addEventListener('click', openUploader);
  const slot = el('span');
  slot.hidden = true;
  return slot;
}

// ---- 관리자: [설정] → [업로더 exe 올리기] ----

const transient = (e) => e?.code === 'offline' || e?.code === 'timeout' || e?.status >= 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SHA_RE = /^\s*([0-9a-fA-F]{64})\b/;
const SHA_VERSION_RE = /^version=(\d{1,6})\s*$/m; // 서버 assets.ts VERSION_RE와 같다

async function sha256Hex(buf) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 55차: 이름의 판 번호와 .sha256 version= 줄이 안 맞음 — 화면은 가운데 대화상자(notice)로도 알린다. */
const versionError = (text) => Object.assign(new Error(text), { modal: true });

/** exe·sha 파일 고르기 → 올릴 [{name, blob, md5}] 과 exe sha256. sha 파일이 없으면 exe에서 계산해 만든다(옛 .sha256이 남지 않게).
 * 55차: KSA_Uploader_vNN.exe면 같은 이름 .sha256이 있어야 하고 그 version= 줄이 NN이어야 한다(옛 KSA_Uploader.exe는 예전처럼). */
export async function installerFiles(picked) {
  const exes = picked.filter((f) => EXE_RE.test(f.name));
  if (exes.length > 1) throw new Error('업로더 exe는 하나만 골라 주세요');
  const exe = exes[0];
  if (!exe) throw new Error('KSA_Uploader_vNN.exe를 골라 주세요');
  if (exe.size > MAX_INSTALLER_BYTES) throw new Error('50 MB를 넘는 파일은 올릴 수 없습니다');
  const v = EXE_RE.exec(exe.name)[1];
  const name = v ? `KSA_Uploader_v${v}.exe` : EXE_NAME;
  const shaPicked = picked.find((f) => f.name.toLowerCase() === `${name}.sha256`.toLowerCase());
  if (v && !shaPicked) throw versionError(`${name}.sha256도 같이 골라 주세요 — exe 이름의 판(v${v})이 빌드 기록(.sha256의 version=)과 같은지 봅니다.`);
  const exeBuf = await exe.arrayBuffer();
  const sha = await sha256Hex(exeBuf);
  let shaBytes = new TextEncoder().encode(`${sha}\r\n`);
  if (shaPicked) {
    shaBytes = new Uint8Array(await shaPicked.arrayBuffer());
    const text = new TextDecoder().decode(shaBytes);
    const m = SHA_RE.exec(text);
    if (!m || m[1].toLowerCase() !== sha) throw new Error('sha256 파일이 이 exe와 맞지 않습니다 — 같은 빌드의 두 파일을 골라 주세요');
    const built = SHA_VERSION_RE.exec(text)?.[1];
    if (v && built !== v) {
      throw versionError(`exe 이름은 v${v}인데 .sha256의 판(version=)은 ${built ? `v${built}` : '없음'}입니다 — 이름을 바꾸지 않은 같은 빌드의 두 파일을 골라 주세요.`);
    }
  }
  return {
    sha,
    files: [
      { name, blob: new Blob([exeBuf]), md5: md5Hex(new Uint8Array(exeBuf)) },
      { name: `${name}.sha256`, blob: new Blob([shaBytes]), md5: md5Hex(shaBytes) },
    ],
  };
}

// kind 없으면 업로더(installer). 30차 리뷰 m11: ETC 시작 기준 DB는 kind 'etc_base'로 같은 길을 탄다.
const sessions = async (files) =>
  (await call('asset_sessions', { files: files.map((f) => ({ kind: f.kind ?? 'installer', name: f.name, size: f.blob.size, md5: f.md5 })) })).results;

/** 파일 하나를 조각씩. 끊기면 기다렸다 상태 질의부터, 세션 만료(stale)면 새 주소로 한 번. */
export async function putFile(f, url, onProgress) {
  let renewed = false;
  let retries = 0;
  let next = 0;
  let resume = false;
  for (;;) {
    try {
      if (resume) {
        const r = await sendChunk({ url, start: -1, total: f.blob.size });
        if (r.done) return;
        next = r.next;
      }
      for (;;) {
        const end = Math.min(next + UPLOAD_CHUNK_BYTES, f.blob.size);
        const r = await sendChunk({ url, start: next, total: f.blob.size }, f.blob.slice(next, end), (p) => onProgress((next + p * (end - next)) / f.blob.size));
        if (r.done) return;
        if (!Number.isInteger(r.next) || r.next <= next) throw Object.assign(new Error('no_progress'), { code: 'internal' });
        next = r.next;
      }
    } catch (e) {
      if (e?.code === 'stale' && !renewed) {
        renewed = true;
        const [r] = await sessions([f]);
        if (r.skip) return;
        url = r.url;
        next = 0;
        resume = false;
        continue;
      }
      if (transient(e) && retries < UPLOAD_RETRY_MS.length) {
        await sleep(UPLOAD_RETRY_MS[retries++]);
        resume = true;
        continue;
      }
      throw e;
    }
  }
}

/** 올리기 → R21(같은 목록으로 다시 물어 전부 skip = Drive에 같은 md5로 다 있음). */
export async function uploadInstaller(files, onProgress = () => {}) {
  const results = await sessions(files);
  for (const [i, r] of results.entries()) {
    if (!r.skip) await putFile(files[i], r.url, (frac) => onProgress(files[i].name, frac));
  }
  const check = await sessions(files);
  if (!check.every((r) => r.skip)) throw Object.assign(new Error('verify'), { code: 'verify' });
}

/** "업로더: KSA_Uploader_v23.exe · 9.6 MB · 2026-11-05 · sha256 1a2b3c4d · v23" (없으면 "업로더: 아직 안 올림").
 * 43차: 버전(.sha256의 version= 줄)이 있어야 설치된 업로더가 스스로 바꾼다 — 같은 빌드의 .sha256을 같이 올려야 한다. */
export function installerLine(info) {
  if (!info) return '업로더: 아직 안 올림';
  const day = info.modified ? new Date(info.modified).toLocaleDateString('sv-SE', { timeZone: 'Asia/Riyadh' }) : '날짜 모름';
  const sha = info.sha256 ? ` · sha256 ${info.sha256.slice(0, 8)}` : '';
  return `업로더: ${info.name} · ${mb(info.size)} · ${day}${sha}${info.version ? ` · v${info.version}` : ''}`;
}

/** 43차: 버전이 없으면(옛 빌드이거나 .sha256 없이 올림) 설치된 업로더가 안 바뀐다는 한 줄, 있으면 null. */
export function installerVersionNote(info) {
  return info && !info.version ? '버전 정보가 없어 설치된 업로더가 스스로 바꾸지 않습니다 — 빌드의 .sha256을 같이 올려 주세요' : null;
}

/** [설정] 대화상자에 넣을 칸 — 현재 업로더 한 줄 + [업로더 exe 올리기]. */
export function installerAdminField() {
  const wrap = el('div', 'field');
  const lab = el('label', null, '업로더 exe');
  lab.htmlFor = 'settings-installer';
  const line = el('p', 'field-note', '업로더: 확인 중…');
  line.id = 'installer-line';
  const input = el('input');
  input.type = 'file';
  input.id = 'settings-installer';
  input.multiple = true;
  input.accept = '.exe,.sha256';
  input.hidden = true;
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const btn = button('업로더 exe 올리기', () => input.click());
  wrap.append(lab, line, btn, input, msg);

  const refresh = () =>
    call('installer_info').then(
      (info) => {
        line.textContent = installerLine(info);
        const note = installerVersionNote(info);
        if (note) msg.textContent = note;
        else if (msg.textContent.startsWith('버전 정보가')) msg.textContent = '';
      },
      () => (line.textContent = '업로더: 정보를 못 읽었습니다'),
    );
  refresh();

  input.addEventListener('change', async () => {
    const picked = Array.from(input.files ?? []);
    input.value = '';
    if (!picked.length) return;
    btn.disabled = true;
    msg.textContent = '';
    try {
      line.textContent = '파일 확인 중…';
      const { files } = await installerFiles(picked);
      await uploadInstaller(files, (name, frac) => (line.textContent = `${name} 올리는 중 ${Math.floor(frac * 100)}%`));
      await refresh();
    } catch (e) {
      msg.textContent =
        e instanceof Error && !('code' in e)
          ? e.message
          : apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', too_large: '50 MB를 넘는 파일은 올릴 수 없습니다', verify: 'Drive 확인에 실패했습니다 — 다시 올려 주세요', fallback: '올리지 못했습니다 — 다시 시도해 주세요' });
      if (e?.modal) notice('업로더 exe의 판 번호가 맞지 않습니다', e.message, { error: true }); // 55차: 기다리지 않는다
      await refresh();
    } finally {
      btn.disabled = false;
    }
  });
  return wrap;
}

// ---- 30차 리뷰 m11: [설정] 'ETC 시작 기준 DB 올리기' — 러너가 앞선 병합본이 없을 때 쓰는 처음 기준(ETC/ETC_병합/기준/). 사람이 Drive 웹에서
// 올린 파일은 앱 권한(drive.file)으로 안 보여서, 업로더 exe와 같은 길(asset_sessions → asset_chunk)로 앱이 올린다. 이름은 서버가 하나로 고정.
export const ETC_BASE_NAME = 'ETC_start_base.db'; // supabase/functions/upload-session/paths.ts ETC_BASE_NAME
export const MAX_ETC_BASE_BYTES = 200 * 1024 * 1024; // upload_rules.json max_file_bytes

/** "ETC 시작 기준: 12.3 MB · 2026-11-07" (없으면 "ETC 시작 기준: 없음 — 첫날은 그날 첫 파일이 기준"). */
export function etcBaseLine(info) {
  if (!info) return 'ETC 시작 기준: 없음 — 첫날은 그날 첫 파일이 기준';
  const day = info.modified ? new Date(info.modified).toLocaleDateString('sv-SE', { timeZone: 'Asia/Riyadh' }) : '날짜 모름';
  return `ETC 시작 기준: ${mb(info.size)} · ${day}`;
}

export function etcBaseAdminField() {
  const wrap = el('div', 'field');
  const lab = el('label', null, 'ETC 시작 기준 DB');
  lab.htmlFor = 'settings-etc-base';
  const line = el('p', 'field-note', 'ETC 시작 기준: 확인 중…');
  const input = el('input');
  input.type = 'file';
  input.id = 'settings-etc-base';
  input.accept = '.db';
  input.hidden = true;
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const btn = button('ETC 시작 기준 DB 올리기', () => input.click());
  wrap.append(lab, line, btn, input, msg);

  const refresh = () =>
    call('etc_base_info').then(
      (info) => (line.textContent = etcBaseLine(info)),
      () => (line.textContent = 'ETC 시작 기준: 정보를 못 읽었습니다'),
    );
  refresh();

  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    btn.disabled = true;
    msg.textContent = '';
    try {
      if (!file.name.toLowerCase().endsWith('.db')) throw new Error('.db 파일을 골라 주세요');
      if (file.size > MAX_ETC_BASE_BYTES) throw new Error('200 MB를 넘는 파일은 올릴 수 없습니다');
      line.textContent = '파일 확인 중…';
      const md5 = await md5Blob(file, (d, t) => (line.textContent = `파일 확인 중 ${Math.floor((d / t) * 100)}%`));
      await uploadInstaller([{ kind: 'etc_base', name: ETC_BASE_NAME, blob: file, md5 }], (_, frac) => (line.textContent = `올리는 중 ${Math.floor(frac * 100)}%`));
      await refresh();
    } catch (e) {
      msg.textContent =
        e instanceof Error && !('code' in e)
          ? e.message
          : apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', too_large: '200 MB를 넘는 파일은 올릴 수 없습니다', verify: 'Drive 확인에 실패했습니다 — 다시 올려 주세요', fallback: '올리지 못했습니다 — 다시 시도해 주세요' });
      await refresh();
    } finally {
      btn.disabled = false;
    }
  });
  return wrap;
}
