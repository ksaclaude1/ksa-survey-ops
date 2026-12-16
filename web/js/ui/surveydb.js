// 69차 [조사DB 내려받기](사용자 "오늘 제출에서 각 조사자들 요소를 선택, 해제할 수 있게 … 해당 날짜에 선택된 조사자들의 전체 DB 다운로드.
// 대신 현장 조사자들 데이터는 따로 GPSLog만"): 오늘 제출 배지 = 고르기 버튼(aria-pressed), [ETC 내려받기] 왼쪽에 [조사DB 내려받기].
// 96차: 버튼은 [내려받기](download.js) 하나로 합침, 날짜를 고를 수 있다. survey_db_list → 파일마다 survey_db_get(크면 조각) → 2개 이상이면 zip 하나(조사자별 폴더, 42차), 1개면 그 파일. 걸러내기(현장 = GPSLog만)는 서버.
// 못 받은 것은 62차 일괄 txt와 같이 이름·이유 대화상자 → [다시 시도] / [M개만 받기] / [취소].
import { call, callBytesRanged } from '../api.js';
import { zipStore } from '../lib/zip.js';
import { pickKey, loadPicks, savePicks, pickedNames, surveyItems, surveyZipName } from '../lib/surveydb.js';
import { el, askDialog, notice } from './dom.js';
import { saveFile, saveAt, pickFolder, dirSupported } from './savedir.js';
import { apiErrorText } from './errors.js';

let busy = false;
let progressText = '';
let current = null; // 마지막으로 그린 dash(배지가 눌리면 버튼만 다시)

const keyOf = (dash) => pickKey(dash.me.name, dash.city_id, dash.today);
export const surveyPicked = (dash) => pickedNames(dash.surveyors, dash.submissions, loadPicks(keyOf(dash)));

function redraw() {
  document.querySelector('.survey-dl')?.replaceWith(surveyDbControl(current));
}

/** 오늘 제출 배지(이미 만든 pill)를 고르기 버튼으로 — 누르면 덮어쓰기를 저장하고 [조사DB 내려받기]만 다시. */
export function pickablePill(dash, name, pill) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `${pill.className} pick`;
  b.append(...pill.childNodes);
  const sync = () => b.setAttribute('aria-pressed', String(surveyPicked(dash).includes(name)));
  sync();
  b.title = '조사DB 내려받기에 넣기/빼기';
  b.addEventListener('click', () => {
    const key = keyOf(dash);
    const picks = loadPicks(key);
    picks[name] = !surveyPicked(dash).includes(name);
    savePicks(key, picks);
    sync();
    redraw();
  });
  return b;
}

/** 받는 중 글(96차: 버튼은 맨 오른쪽 [내려받기](download.js)로 합침 — 여기는 진행 글만). */
export function surveyDbControl(dash) {
  current = dash;
  const wrap = el('span', 'survey-dl');
  if (progressText) {
    const p = el('span', 'lab bulk-progress', progressText);
    p.setAttribute('role', 'status');
    wrap.append(p);
  }
  return wrap;
}

const show = (t) => {
  progressText = t;
  const p = document.querySelector('.survey-dl .bulk-progress');
  if (p) p.textContent = t;
  else if (t) redraw();
};

/** 이유 코드 → 짧은 글. */
const failText = (code) => apiErrorText({ code }, {
  not_found: '파일이 사라졌습니다', too_large: '파일이 너무 큽니다(300 MB 넘음)', changed: '받는 사이 파일이 바뀌었습니다', fallback: '받지 못했습니다',
});

/** items → {got: Map(path → Uint8Array), failed: Map(path → 코드)}. */
// 118차(사용자 「조사db 다운로드 되게 오래 걸려」): 한 개씩 → FETCH_CONCURRENCY개씩 동시에. 받는 양은 같다.
export const FETCH_CONCURRENCY = 3;

export async function fetchItems(day, items, { get = callBytesRanged, onProgress = () => {}, concurrency = FETCH_CONCURRENCY } = {}) {
  const got = new Map();
  const failed = new Map();
  let next = 0;
  let started = 0;
  const worker = async () => {
    while (next < items.length) {
      const it = items[next++];
      onProgress(started++, items.length);
      try {
        const data = await get('survey_db_get', { day, name: it.name, rel: it.rel }, it.size);
        got.set(it.path, new Uint8Array(data instanceof Blob ? await data.arrayBuffer() : data));
      } catch (e) {
        failed.set(it.path, e?.code ?? 'offline');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  return { got, failed };
}

function askFailed(total, got, failed) {
  const list = el('ul', 'bulk-fail-list');
  for (const [path, code] of [...failed].sort((a, b) => a[0].localeCompare(b[0]))) list.append(el('li', null, `${path} — ${failText(code)}`));
  const buttons = [['다시 시도', 'retry', 'btn'], ...(got.size ? [[`${got.size}개만 받기`, 'go', 'btn primary']] : []), ['취소', null, 'btn']];
  const q = got.size ? `${total}개 중 ${got.size}개만 받을까요?` : `${total}개 모두 받지 못했습니다`;
  return askDialog(q, buttons, [`${failed.size}개를 받지 못했습니다`, list], 'notice notice-error bulk-fail', got.size ? 'go' : 'retry', 'alertdialog');
}

/** deps는 테스트용. 96차: day = [내려받기]에서 고른 날(기본 오늘). 고른 조사자는 오늘 제출 배지 그대로. */
export async function surveyDownload(dash, deps = {}, day = dash.today) {
  if (busy) return;
  // 122차(사용자 「조사DB 내려 받을 때 폴더 지정할 수 있게 해줘」): 누르자마자(사용자 동작 안에서) 저장 폴더를 고른다 — 고르면 그 안에
  // YYYYMMDD_이름(조사DB)/… 그대로 풀어 쓰고(zip 안 만듦), [다운로드 폴더로 받기]·안 되는 브라우저면 예전처럼 zip 하나. 창은 id로 마지막 자리 기억.
  const d = { call, get: callBytesRanged, save: saveFile, saveAt, ask: askFailed, note: notice,
    pick: () => (dirSupported() ? pickFolder('ksa-surveydb') : 'download'), ...deps };
  const names = surveyPicked(dash);
  busy = true;
  try {
    const dir = await d.pick();
    if (!dir) return;
    show('목록 확인 중');
    let list;
    try {
      list = await d.call('survey_db_list', { day, names }, { timeout: 90_000 });
    } catch (e) {
      show('');
      return await d.note('내려받지 못했습니다', `조사DB 목록을 불러오지 못했습니다 — ${apiErrorText(e, { forbidden: '조사자·관리자만 받을 수 있습니다', fallback: '다시 시도하세요' })}`, { error: true });
    }
    const items = surveyItems(list.people, day);
    if (!items.length) {
      show('');
      return await d.note('내려받을 파일이 없습니다', `고른 조사자가 ${day}에 올린 조사DB가 없습니다`);
    }
    const onProgress = (i, n) => show(`조사DB 받는 중 ${i + 1}/${n}`);
    const { got, failed } = await fetchItems(day, items, { get: d.get, onProgress });
    while (failed.size) {
      show('');
      const a = await d.ask(items.length, got, failed);
      if (a === 'go') break;
      if (a !== 'retry') return;
      const again = items.filter((i) => failed.has(i.path));
      const r = await fetchItems(day, again, { get: d.get, onProgress });
      failed.clear();
      for (const [p, v] of r.got) got.set(p, v);
      for (const [p, v] of r.failed) failed.set(p, v);
    }
    const kept = items.filter((i) => got.has(i.path));
    if (dir !== 'download') {
      for (const [i, it] of kept.entries()) {
        show(`저장 중 ${i + 1}/${kept.length}`);
        await d.saveAt(dir, it.path, got.get(it.path));
      }
      show('');
      return await d.note('내려받았습니다', `${dir.name} 폴더에 파일 ${kept.length}개를 조사자별 폴더(${day.replaceAll('-', '')}_이름(조사DB))로 저장했습니다`);
    }
    if (kept.length === 1) {
      show('');
      await d.save(null, kept[0].rel.split('/').pop(), got.get(kept[0].path), 'application/octet-stream');
      return;
    }
    show('zip 만드는 중');
    const city = dash.cities?.find((c) => c.id === dash.city_id)?.name;
    const name = surveyZipName(city, day);
    // ponytail: 저장만(압축 없음)·zip64 없음 — 4 GB까지, 전부 메모리에. 넘치면 스트리밍 zip으로.
    await d.save(null, name, zipStore(kept.map((i) => ({ name: i.path, data: got.get(i.path) }))), 'application/zip');
    show('');
    await d.note('내려받았습니다', `${name} — 파일 ${kept.length}개를 조사자별 폴더로 다운로드 폴더에 받았습니다`);
  } finally {
    busy = false;
    progressText = '';
    if (current) redraw();
  }
}
