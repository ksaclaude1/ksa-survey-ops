// 12-18(사용자 「바운더리 shp들 내려 받을 수 있게 · 메인도로/골목길 체크박스 · 전체/진행중/진행예정/완료 체크박스 — 해당되는 것만 shp로」):
// 현황 머리줄 [바운더리 SHP 내려받기] → 종류·상태 고르기(개수가 바로 보임) → zip 하나:
//   {도시}_골목길_바운더리.shp…, {도시}_메인도로_바운더리.shp…(폴리곤 레이어 하나씩, 속성 = lib/shpwrite boundaryLayerFiles),
//   폴리곤이 없는 메인 링크 묶음은 {도시}_메인도로_링크/{bid}/(링크 SHP — 묶음 내려받기와 같은 mainShpFiles).
import { call, callBytes } from '../api.js';
import { boundaryLayerFiles } from '../lib/shpwrite.js';
import { mainShpFiles } from '../lib/mainshp.js';
import { isLinkGroup } from '../lib/linkgroup.js';
import { zipStore } from '../lib/zip.js';
import { safeSeg, bulkZipName, ymd, zipEntries, bulkFailText } from '../lib/bulktxt.js';
import { el, button, askDialog, notice } from './dom.js';
import { saveFile } from './savedir.js';

export const SHP_KINDS = [['main', '메인도로'], ['alley', '골목길']];
export const SHP_STATUSES = ['진행중', '진행예정', '완료'];
const kindOf = (b) => b.kind ?? 'alley';
const hasPoly = (b) => b.polygon?.some((r) => r?.length >= 3);

/** 고른 종류·상태의 바운더리 → {poly: {main, alley}(폴리곤 있는 것), links(폴리곤 없는 메인 링크 묶음), none(모양 없음)}. */
export function shpTargets(boundaries, kinds, statuses) {
  const hit = boundaries.filter((b) => kinds.has(kindOf(b)) && statuses.has(b.status));
  return {
    poly: { main: hit.filter((b) => kindOf(b) === 'main' && hasPoly(b)), alley: hit.filter((b) => kindOf(b) === 'alley' && hasPoly(b)) },
    links: hit.filter((b) => !hasPoly(b) && isLinkGroup(b)),
    none: hit.filter((b) => !hasPoly(b) && !isLinkGroup(b)),
    count: hit.length,
  };
}

/** zip 항목 — 폴리곤 레이어 둘 + 링크 묶음 폴더. links = mainShpFiles 결과(Map bid → {files}|{fail}). */
export function shpEntries(city, t, links = new Map()) {
  const c = safeSeg(city, '도시');
  const out = [];
  for (const [k, ko] of SHP_KINDS) if (t.poly[k].length) out.push(...boundaryLayerFiles(`${c}_${ko}_바운더리`, t.poly[k]));
  const failed = [];
  for (const b of t.links) {
    const r = links.get(b.bid);
    if (r?.files) out.push(...zipEntries(`${c}_메인도로_링크/${safeSeg(b.bid)}`, r.files));
    else failed.push(`${b.bid} — ${bulkFailText(r?.fail ?? 'shp_error')}`);
  }
  return { entries: out, failed };
}

function checkbox(label, checked, onChange) {
  const lab = el('label', 'shp-opt');
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = checked;
  cb.addEventListener('change', () => onChange(cb));
  lab.append(cb, document.createTextNode(` ${label}`));
  return { lab, cb };
}

/** 고르기 대화상자 → {kinds, statuses} | null. */
async function pick(boundaries) {
  const kinds = new Set(['main', 'alley']);
  const statuses = new Set(SHP_STATUSES);
  const count = el('p', 'dlg-text shp-count');
  const sync = () => {
    const t = shpTargets(boundaries, kinds, statuses);
    count.textContent = `${t.count}개 — 메인도로 ${t.poly.main.length + t.links.length + t.none.filter((b) => kindOf(b) === 'main').length} · 골목길 ${t.poly.alley.length + t.none.filter((b) => kindOf(b) === 'alley').length}`;
  };
  const kindRow = el('div', 'shp-row');
  kindRow.append(el('span', 'shp-row-head', '종류'));
  for (const [k, ko] of SHP_KINDS) {
    kindRow.append(checkbox(ko, true, (cb) => { cb.checked ? kinds.add(k) : kinds.delete(k); sync(); }).lab);
  }
  const statusRow = el('div', 'shp-row');
  statusRow.append(el('span', 'shp-row-head', '상태'));
  const each = [];
  const all = checkbox('전체', true, (cb) => {
    for (const [s, x] of each) { x.checked = cb.checked; cb.checked ? statuses.add(s) : statuses.delete(s); }
    sync();
  });
  statusRow.append(all.lab);
  for (const s of SHP_STATUSES) {
    const x = checkbox(s, true, (cb) => {
      cb.checked ? statuses.add(s) : statuses.delete(s);
      all.cb.checked = statuses.size === SHP_STATUSES.length;
      sync();
    });
    each.push([s, x.cb]);
    statusRow.append(x.lab);
  }
  sync();
  const go = await askDialog('바운더리 SHP 내려받기', [['내려받기', 'go', 'btn primary'], ['취소', null, 'btn']],
    [kindRow, statusRow, count, el('p', 'assign-note', '종류마다 폴리곤 레이어 하나(속성: BID·KIND·STATUS·ASSIGNEE·LEN_M·DONE_M·START_D·END_D·WEEK) — zip 하나로 받습니다')], 'notice shp-pick', 'go');
  return go === 'go' ? { kinds, statuses } : null;
}

let busy = false;
/** 머리줄 단추(관리자·열람자). deps는 테스트용. */
export function shpButton(dash, deps = {}) {
  const d = { call, callBytes, save: saveFile, note: notice, ask: pick, links: mainShpFiles, ...deps };
  const b = button('바운더리 SHP 내려받기', async () => {
    if (busy) return;
    const bs = dash.boundaries ?? [];
    const choice = await d.ask(bs);
    if (!choice) return;
    const t = shpTargets(bs, choice.kinds, choice.statuses);
    if (!t.count) return d.note('내려받을 바운더리가 없습니다', '고른 종류·상태에 맞는 바운더리가 없습니다');
    busy = true;
    b.disabled = true;
    const label = b.textContent;
    b.textContent = 'SHP 만드는 중…';
    try {
      const links = t.links.length ? await d.links(dash.city_id, bs, t.links, { call: d.call, callBytes: d.callBytes }) : new Map();
      const city = dash.cities?.find((c) => c.id === dash.city_id)?.name;
      const { entries, failed } = shpEntries(city, t, links);
      if (!entries.length) return d.note('내려받지 못했습니다', ['만들 수 있는 SHP가 없습니다', ...failed], { error: true });
      const name = bulkZipName(city, '바운더리SHP', ymd(dash));
      await d.save(null, name, zipStore(entries), 'application/zip');
      const lines = [`${name} — 골목길 ${t.poly.alley.length}개 · 메인도로 ${t.poly.main.length + t.links.length - failed.length}개를 다운로드 폴더에 받았습니다`];
      if (t.none.length) lines.push(`모양(폴리곤·링크)이 없어 뺀 것 ${t.none.length}개: ${t.none.map((x) => x.bid).slice(0, 10).join(', ')}${t.none.length > 10 ? ' …' : ''}`);
      if (failed.length) lines.push(`링크 SHP를 못 만든 것 ${failed.length}개`, ...failed.slice(0, 10));
      await d.note('내려받았습니다', lines);
    } catch {
      await d.note('내려받지 못했습니다', 'SHP를 만들지 못했습니다 — 다시 시도하세요', { error: true });
    } finally {
      busy = false;
      b.disabled = false;
      b.textContent = label;
    }
  }, 'btn bulk-shp');
  b.title = '종류(메인도로·골목길)와 상태(진행중·진행예정·완료)를 골라 해당 바운더리만 SHP로';
  return b;
}
