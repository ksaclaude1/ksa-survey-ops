// 현황 [내려받기]의 저장 폴더 — File System Access API(showDirectoryPicker: Chrome·Edge·Whale·Opera). 고른 폴더 핸들은
// IndexedDB에 둬서 다시 열어도 그대로(권한은 브라우저가 다시 물을 수 있다 — 누를 때 다시 요청). 안 되는 브라우저(Firefox·Safari)나
// 폴더를 안 골랐으면 보통 내려받기(a[download]).

import { askDialog } from './dom.js';

const DB = 'ksa-savedir';
const STORE = 'h';
const KEY = 'dir';

export const dirSupported = () => typeof globalThis.showDirectoryPicker === 'function';

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      let tx;
      let req;
      try {
        tx = db.transaction(STORE, mode);
        req = fn(tx.objectStore(STORE)); // 복제 안 되는 값(DataCloneError)은 여기서 던진다
      } catch (e) {
        db.close();
        return reject(e);
      }
      tx.oncomplete = () => {
        db.close();
        resolve(req.result);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

let dir = null;
let loading = null;

/** 저장해 둔 폴더 핸들(없으면 null). 보관이 안 되는 환경(사생활 보호 모드 등)이면 그냥 null. */
export function savedDir() {
  loading ??= dirSupported() ? idb('readonly', (s) => s.get(KEY)).then((h) => (dir = h ?? null), () => null) : Promise.resolve(null);
  return loading.then(() => dir);
}

/** 지금 아는 폴더 이름(그리기용, 동기). */
export const dirName = () => dir?.name ?? null;

// 42차(사용자 "파일들 내려 받기 할 때 C드라이브는 안되는데 되게 해줘"): Chrome·Edge 고르기 창은 C:\ 바로·사용자 폴더 자체·Windows·
// Program Files·AppData를 일부러 막고(브라우저 규칙 — 못 바꾼다), 화면엔 닫기와 같은 AbortError만 온다. 그래서 처음 한 번 안내하고,
// 창은 다운로드 폴더에서 열고(startIn), 목적마다 id로 마지막 자리를 기억하고, 못 고르면 다시 고르기/다운로드 폴더로 받기를 묻는다.
export const PICK_HINT = 'C:\\ 바로 아래나 사용자 폴더 자체는 브라우저가 막습니다 — 그 안에 폴더를 하나 만들어 고르세요 (예: C:\\KSA)';
export const PICK_FAIL = '폴더를 고르지 않았거나 브라우저가 그 폴더를 막았습니다';
const HINT_KEY = 'ksa_pick_hint_seen';

/** 폴더 고르기 창(showDirectoryPicker는 모두 여기로). 반환 핸들 | 'download'(다운로드 폴더로 받기) | null(취소). 그 밖 오류(권한 등)는 던진다. */
export async function pickFolder(id, { picker = (o) => globalThis.showDirectoryPicker(o), ask = askDialog, store = globalThis.localStorage } = {}) {
  let seen = false;
  try {
    seen = store.getItem(HINT_KEY) === '1';
    store.setItem(HINT_KEY, '1');
  } catch {} // 사생활 보호 모드 등 — 그럼 매번 안내
  if (!seen && (await ask('저장 폴더 고르기', [['폴더 고르기', 'pick', 'btn primary']], PICK_HINT, 'notice', 'pick')) !== 'pick') return null;
  for (;;) {
    try {
      return await picker({ id, mode: 'readwrite', startIn: 'downloads' });
    } catch (e) {
      if (e?.name !== 'AbortError') throw e;
    }
    const c = await ask('폴더를 고르지 못했습니다', [['다시 고르기', 'retry', 'btn primary'], ['다운로드 폴더로 받기', 'download', 'btn'], ['취소', null, 'btn']],
      [PICK_FAIL, PICK_HINT], 'notice', 'retry');
    if (c !== 'retry') return c;
  }
}

/** [저장 폴더 선택] — 고른 폴더를 기억한다. [다운로드 폴더로 받기]면 기억한 폴더를 지워 보통 내려받기로. 반환 핸들 | 'download' | null. */
export async function pickDir() {
  const h = await pickFolder('ksa-save');
  if (h === 'download') {
    dir = null;
    loading = Promise.resolve(null);
    try {
      await idb('readwrite', (s) => s.delete(KEY));
    } catch {}
    return h;
  }
  if (!h) return null;
  dir = h;
  loading = Promise.resolve(h);
  try {
    await idb('readwrite', (s) => s.put(h, KEY));
  } catch {}
  return h;
}

/**
 * 누른 직후(사용자 동작 안에서) 부른다 — 쓰기 권한을 확인·요청해 두면 링크를 받느라 오래 걸려도 나중에 쓸 수 있다.
 * 폴더가 없거나 권한을 못 받으면 null(→ 보통 내려받기).
 */
export async function readyDir() {
  const h = await savedDir();
  if (!h) return null;
  try {
    const o = { mode: 'readwrite' };
    if ((await h.queryPermission(o)) === 'granted' || (await h.requestPermission(o)) === 'granted') return h;
  } catch {}
  return null;
}

// 159차: 마지막 누름(마우스·키) 시각 — 브라우저의 '누른 직후'(Chrome 약 5초)보다 조금 짧게 본다.
const GESTURE_MS = 4000;
let lastGesture = 0;
for (const type of ['pointerdown', 'keydown']) globalThis.addEventListener?.(type, () => { lastGesture = performance.now(); }, true);

/** h(폴더)가 있으면 그 안에 같은 이름으로 덮어쓰고 'folder', 없으면 브라우저 내려받기로 'download'. */
export async function saveFile(h, name, data, type = 'text/plain') {
  const blob = new Blob([data], { type });
  if (h) {
    const fh = await h.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
    return 'folder';
  }
  // 159차(사용자 11-27 「바운더리 이름 눌러도 txt 파일 다운로드가 안돼 … 아무것도 안 떠」): 누른 뒤 Drive에서 받느라 시간이 지나면
  // 브라우저가 이 내려받기를 '자동 다운로드'로 보고, 그 사이트를 한 번 막았으면 말없이 막는다(주소창 작은 아이콘뿐). 누른 직후가
  // 아니면(userActivation, 또는 마지막 누름에서 GESTURE_MS 넘게 지남) [내려받기] 창을 띄워 그 클릭으로 받는다 — 막히지 않는다.
  // 닫으면 'cancelled'(받은 것 없음, 오류 아님).
  if ((globalThis.navigator?.userActivation && !navigator.userActivation.isActive) || performance.now() - lastGesture > GESTURE_MS) {
    if ((await askDialog('내려받기 준비됨', [['내려받기', true, 'btn primary']], name, 'notice', true)) !== true) return 'cancelled';
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return 'download';
}

/** 122차: h(폴더) 안 'a/b/c.db' 경로에 — 중간 폴더는 만든다. */
export async function saveAt(h, path, data, type = 'application/octet-stream') {
  const parts = path.split('/');
  const name = parts.pop();
  let dir = h;
  for (const p of parts) if (p) dir = await dir.getDirectoryHandle(p, { create: true });
  return saveFile(dir, name, data, type);
}
