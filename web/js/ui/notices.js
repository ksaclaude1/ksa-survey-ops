// 149차(사용자 2026-11-26 「공지사항 같은 게시판 … 게시글 검색할 수 있는 기능이랑 카테고리도」): 공지 게시판 대화상자.
// 누구나 읽기 · 관리자만 쓰기·고치기·지우기(서버 SQL도 본다). 목록은 열 때 한 번 받고, 검색·카테고리 거르기는 받은 목록에서(DB 요청 없음).
// 새 글 표시: 대시보드 응답의 notice_latest.id > 이 브라우저가 마지막으로 본 id(localStorage — DB를 안 쓴다).
import { el, button } from './dom.js';
import { call, callBytesRanged, sendChunk } from '../api.js';
import { md5Blob } from '../lib/md5.js';
import { UPLOAD_CHUNK_BYTES } from '../config.js';
import { apiErrorText } from './errors.js';

// 카테고리 — 사용자가 정해 주면 여기만 바꾼다(서버는 1~30자 글이면 받는다). 첫 값이 새 글 기본값.
export const CATEGORIES = ['일반'];

const SEEN_KEY = 'ksa_notice_seen';

const CSS = `
.nt-dlg { width: min(760px, calc(100vw - 32px)); }
.nt-tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 8px 0 12px; }
.nt-tools input[type=search] { flex: 1 1 200px; min-width: 0; }
.nt-list { display: grid; gap: 0; max-height: min(60vh, 560px); overflow: auto; border-top: 1px solid var(--hair, #e3e7ee); }
.nt-item { border-bottom: 1px solid var(--hair, #e3e7ee); }
.nt-head { display: flex; align-items: center; gap: 8px; width: 100%; padding: 10px 4px; border: 0; background: none; text-align: left; cursor: pointer; font: inherit; color: inherit; }
.nt-head:hover { background: var(--raised, #f4f6f9); }
.nt-cat { flex: none; padding: 1px 8px; border-radius: 999px; font-size: 12px; background: var(--bg, #eef1f5); }
.nt-title { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; font-weight: 600; }
.nt-pin { flex: none; font-size: 12px; color: var(--wait, #b4540a); font-weight: 600; }
.nt-new { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--wait, #d9480f); }
.nt-meta { flex: none; font-size: 12px; color: var(--faint, #6b7280); white-space: nowrap; }
.nt-body { padding: 4px 4px 14px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.6; }
.nt-acts { display: flex; gap: 6px; padding: 0 4px 12px; }
.nt-form { display: grid; gap: 8px; padding: 12px; margin-bottom: 12px; border-radius: 8px; background: var(--bg, #f4f6f9); }
.nt-form .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.nt-form input[type=text] { flex: 1 1 240px; min-width: 0; }
.nt-form textarea { width: 100%; min-height: 160px; resize: vertical; font: inherit; }
.nt-empty { padding: 16px 4px; color: var(--faint, #6b7280); }
.nt-dlg.nt-top { margin: 5vh auto auto; }
.nt-files { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 4px 12px; align-items: flex-start; }
.nt-files a.nt-shot { display: block; max-width: 100%; }
.nt-files img { display: block; max-width: min(100%, 680px); max-height: 480px; border-radius: 6px; border: 1px solid var(--hair, #e3e7ee); background: var(--bg, #f4f6f9); }
.nt-attach { display: grid; gap: 6px; }
.nt-attach ul { margin: 0; padding-left: 18px; }
.nt-attach li { display: flex; gap: 8px; align-items: center; }
.nt-attach li span { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 600px) { .nt-meta { display: none; } }
`;

function injectCss() {
  if (document.getElementById('notices-css')) return;
  const s = el('style');
  s.id = 'notices-css';
  s.textContent = CSS;
  document.head.append(s);
}

/** 이 브라우저가 마지막으로 본 공지 id(없으면 0). 저장소가 막혀도(사생활 창) 0 — 화면은 그대로 돈다. */
export function seenNoticeId(name = '') {
  try {
    return Number(localStorage.getItem(`${SEEN_KEY}:${name}`)) || 0; // 사람마다(같은 PC를 같이 써도)
  } catch {
    return 0;
  }
}
function markSeen(id, name = '') {
  try {
    if (id > seenNoticeId(name)) localStorage.setItem(`${SEEN_KEY}:${name}`, String(id));
  } catch {
    /* 저장 못 해도 다음에 또 점이 보일 뿐 */
  }
}

/** 새 글이 있나(대시보드 notice_latest 기준). */
export function hasNewNotice(latest, seen = 0) {
  return !!(latest && Number(latest.id) > seen);
}

/** 검색어(제목·본문·카테고리·작성자, 띄어쓰기로 나눈 낱말 모두 포함) + 카테고리('' = 전부)로 거른다. */
export function filterNotices(list, q, cat = '') {
  const words = String(q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter((n) => {
    if (cat && n.category !== cat) return false;
    const hay = `${n.title}\n${n.body}\n${n.category}\n${n.author}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

// 12-16(사용자 「공지에 파일이 안올라가네. 내려 받을 수도 있어야 돼. 이미지도 보여지게」): 첨부 — Drive 공지첨부 폴더(asset_sessions kind notice,
// 관리자), 받기는 notice_file_get(누구나). 사진은 글 안에 보이고(누르면 크게), 나머지는 [⬇ 이름] 단추로 내려받는다.
export const NOTICE_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.pdf', '.txt', '.csv', '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt',
  '.hwp', '.hwpx', '.zip', '.7z', '.kml', '.kmz', '.geojson', '.json', '.shp', '.shx', '.dbf', '.prj', '.cpg', '.mp4', '.mov'];
const IMG_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];
// 12-21(사용자 「500mb 로 올려줘」) 한 개 500 MB — 서버 MAX_NOTICE_BYTES와 같은 값. 받기는 크면 조각(callBytesRanged).
export const MAX_NOTICE_FILE = 500 * 1024 * 1024;
const MAX_FILE = MAX_NOTICE_FILE;
export const getNoticeFile = (f, get = callBytesRanged) => get('notice_file_get', { name: f.name }, f.size);
const MAX_FILES = 10;
const extOf = (name) => { const i = String(name).lastIndexOf('.'); return i < 0 ? '' : String(name).slice(i).toLowerCase(); };
export const isImage = (name) => IMG_EXT.includes(extOf(name));
const sizeText = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Drive에 둘 이름 = n{시각36진}{임의}_{원래 이름}(쓸 수 없는 글자는 _, 90자 — 끝(확장자)을 남긴다). 서버 NOTICE_RE와 같은 모양. */
export function noticeFileName(label, now = Date.now(), rand = Math.random()) {
  const safe = String(label).replace(/[/\\:*?"<>|\x00-\x1f]/g, '_').trim().slice(-90).replace(/[. ]+$/, '') || 'file';
  return `n${now.toString(36).padStart(8, '0')}${Math.floor(rand * 36 ** 4).toString(36).padStart(4, '0')}_${safe}`;
}

/** 12-17 점검: 공지 올리기·고치기 실패 문구 — 코드 없는 오류는 파일 읽기(md5Blob)에서 난 것. */
export function saveErrorText(e) {
  if (!e?.code) return '파일을 읽지 못했습니다 — 파일이 그대로 있는지 확인하고 다시 붙여 주세요';
  return apiErrorText(e, {
    too_large: '파일이 너무 큽니다(한 개 500 MB까지) — 그 파일을 빼고 다시 올려 주세요',
    md5_mismatch: '파일이 올라가다 깨졌습니다 — [올리기]를 다시 눌러 주세요',
    forbidden: '관리자만 공지를 올리거나 고칠 수 있습니다',
  });
}

/** 파일 하나를 공지첨부 폴더로(이미 같은 이름·md5면 서버가 skip). onProgress(0~1). */
async function uploadNoticeFile(file, name, onProgress = () => {}) {
  const md5 = await md5Blob(file);
  const { results } = await call('asset_sessions', { files: [{ kind: 'notice', name, size: file.size, md5 }] });
  const r = results?.[0];
  if (!r || r.skip) return;
  for (let start = 0; ; ) {
    const res = await sendChunk({ url: r.url, start, total: file.size }, file.slice(start, start + UPLOAD_CHUNK_BYTES),
      (p) => onProgress((start + p * Math.min(UPLOAD_CHUNK_BYTES, file.size - start)) / file.size));
    if (res.done) {
      if (res.md5 && res.md5 !== md5) throw Object.assign(new Error('md5'), { code: 'md5_mismatch' });
      return;
    }
    if (!(res.next > start)) throw Object.assign(new Error('no_progress'), { code: 'offline' });
    start = res.next;
  }
}
const fmt = (iso) => (iso ? new Date(iso).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Riyadh' }) : '');

/** 게시판 열기. me = { is_admin }. onSeen() = 다 본 뒤(머리줄 점 끄기).
 * opts.expand = 펼쳐 둘 글 id, opts.top = 화면 위쪽에(12-09 새 공지 자동 띄우기). */
export function openNotices(me, onSeen = () => {}, opts = {}) {
  injectCss();
  const seenBefore = seenNoticeId(me?.name);
  const dlg = el('dialog', `dlg nt-dlg${opts.top ? ' nt-top' : ''}`);
  dlg.setAttribute('aria-labelledby', 'nt-title');
  const title = el('h2', null, '공지사항');
  title.id = 'nt-title';
  const head = el('div', 'dlg-head');
  head.append(title, button('닫기', () => dlg.close()));
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');

  const q = el('input');
  q.type = 'search';
  q.placeholder = '검색(제목·내용·작성자)';
  q.setAttribute('aria-label', '공지 검색');
  const cat = el('select');
  cat.setAttribute('aria-label', '카테고리');
  const tools = el('div', 'nt-tools');
  tools.append(q, cat);
  const formBox = el('div');
  const listBox = el('div', 'nt-list');
  listBox.setAttribute('aria-live', 'polite');
  if (me?.is_admin) tools.append(button('새 글', () => showForm(null), 'btn primary sm'));

  let list = [];
  const open = new Set(opts.expand ? [Number(opts.expand)] : []);
  const blobs = new Map(); // 첨부 name → blob 주소(한 번 받은 것은 다시 안 받음)
  const blobOf = (f) => {
    const { name } = f;
    if (!blobs.has(name)) {
      blobs.set(name, getNoticeFile(f).then((buf) => URL.createObjectURL(new Blob([buf], { type: isImage(name) ? `image/${extOf(name).slice(1).replace('jpg', 'jpeg')}` : 'application/octet-stream' }))));
      blobs.get(name).catch(() => blobs.delete(name)); // 실패하면 다음에 다시
    }
    return blobs.get(name);
  };
  function attachments(files) {
    const box = el('div', 'nt-files');
    for (const f of files) {
      if (isImage(f.name)) {
        const a = el('a', 'nt-shot');
        a.target = '_blank';
        a.title = `${f.label} — 누르면 크게`;
        const img = el('img');
        img.alt = f.label;
        a.append(img);
        blobOf(f).then((url) => { img.src = a.href = url; }, () => a.replaceChildren(el('span', 'nt-meta', `사진을 못 불러옴: ${f.label}`)));
        box.append(a);
      } else {
        const b = button(`⬇ ${f.label} (${sizeText(f.size)})`, async () => {
          b.disabled = true;
          try {
            const a = el('a');
            a.href = await blobOf(f);
            a.download = f.label;
            a.click();
          } catch (e) {
            msg.textContent = apiErrorText(e);
          } finally {
            b.disabled = false;
          }
        }, 'btn sm');
        box.append(b);
      }
    }
    return box;
  }

  function fillCats() {
    const cats = [...new Set([...CATEGORIES, ...list.map((n) => n.category)])];
    const cur = cat.value;
    cat.replaceChildren(new Option('전체 카테고리', ''), ...cats.map((c) => new Option(c, c)));
    cat.value = cats.includes(cur) ? cur : '';
  }

  function draw() {
    const shown = filterNotices(list, q.value, cat.value);
    if (!shown.length) {
      listBox.replaceChildren(el('p', 'nt-empty', list.length ? '찾는 글이 없습니다' : '아직 공지가 없습니다'));
      return;
    }
    listBox.replaceChildren(...shown.map((n) => item(n)));
  }

  function item(n) {
    const box = el('article', 'nt-item');
    const h = el('button', 'nt-head');
    h.type = 'button';
    h.setAttribute('aria-expanded', String(open.has(n.id)));
    if (n.id > seenBefore) {
      const dot = el('span', 'nt-new');
      dot.title = '새 글';
      h.append(dot);
    }
    h.append(el('span', 'nt-cat', n.category));
    if (n.pinned) h.append(el('span', 'nt-pin', '고정'));
    h.append(el('span', 'nt-title', n.title), el('span', 'nt-meta', `${n.author} · ${fmt(n.created_at)}`));
    h.addEventListener('click', () => {
      if (open.has(n.id)) open.delete(n.id);
      else open.add(n.id);
      draw();
    });
    box.append(h);
    if (open.has(n.id)) {
      box.append(el('div', 'nt-body', n.body || (n.files?.length ? '' : '(내용 없음)')));
      if (n.files?.length) box.append(attachments(n.files));
      if (me?.is_admin) {
        const acts = el('div', 'nt-acts');
        let armed = false;
        const del = button('삭제', async () => {
          if (!armed) {
            armed = true;
            del.textContent = '한 번 더 누르면 삭제';
            return;
          }
          await run(() => call('notice_delete', { id: n.id }));
        }, 'btn sm');
        acts.append(button('고치기', () => showForm(n), 'btn sm'), del);
        box.append(acts);
      }
    }
    return box;
  }

  function showForm(n) {
    const f = el('div', 'nt-form');
    const c = el('select');
    c.setAttribute('aria-label', '카테고리');
    const cats = [...new Set([...CATEGORIES, ...(n ? [n.category] : [])])];
    c.append(...cats.map((x) => new Option(x, x)));
    c.value = n?.category ?? CATEGORIES[0];
    const t = el('input');
    t.type = 'text';
    t.maxLength = 200;
    t.placeholder = '제목';
    t.setAttribute('aria-label', '제목');
    t.value = n?.title ?? '';
    const pinL = el('label');
    const pin = el('input');
    pin.type = 'checkbox';
    pin.checked = !!n?.pinned;
    pinL.append(pin, document.createTextNode(' 맨 위 고정'));
    const b = el('textarea');
    b.maxLength = 20000;
    b.placeholder = '내용';
    b.setAttribute('aria-label', '내용');
    b.value = n?.body ?? '';
    const row1 = el('div', 'row');
    row1.append(c, t, pinL);
    const keep = [...(n?.files ?? [])];
    const adds = [];
    const pick = el('input');
    pick.type = 'file';
    pick.multiple = true;
    pick.accept = NOTICE_EXT.join(',');
    pick.setAttribute('aria-label', '파일 붙이기');
    const fileList = el('ul');
    const attach = el('div', 'nt-attach');
    const drawFiles = () => fileList.replaceChildren(...[...keep.map((f) => [f.label, f.size, () => keep.splice(keep.indexOf(f), 1)]),
      ...adds.map((f) => [f.name, f.size, () => adds.splice(adds.indexOf(f), 1)])].map(([label, size, drop]) => {
      const li = el('li');
      li.append(el('span', null, `${isImage(label) ? '🖼' : '📎'} ${label} (${sizeText(size)})`), button('빼기', () => { drop(); drawFiles(); }, 'btn sm'));
      return li;
    }));
    pick.addEventListener('change', () => {
      for (const f of pick.files) {
        if (keep.length + adds.length >= MAX_FILES) { msg.textContent = `첨부는 ${MAX_FILES}개까지입니다`; break; }
        if (!NOTICE_EXT.includes(extOf(f.name))) { msg.textContent = `붙일 수 없는 종류입니다: ${f.name}`; continue; }
        if (f.size > MAX_FILE) { msg.textContent = `500 MB가 넘습니다: ${f.name}`; continue; }
        if (!f.size) continue;
        adds.push(f);
      }
      pick.value = '';
      drawFiles();
    });
    attach.append(el('label', null, '첨부(사진·문서, 10개·한 개 500 MB까지 — 사진은 글 안에 보입니다)'), pick, fileList);
    drawFiles();
    const row2 = el('div', 'row');
    row2.append(
      button(n ? '고친 내용 저장' : '올리기', () => {
        if (!t.value.trim()) {
          msg.textContent = '제목을 넣어 주세요';
          t.focus();
          return;
        }
        // 12-17 점검: 올리는 동안 칸·버튼을 막는다(두 번 눌러 공지가 둘 생기던 길) — 끝나면 성공·실패 상관없이 풂.
        const ctrls = [...f.querySelectorAll('button, input, select, textarea')];
        for (const x of ctrls) x.disabled = true;
        return run(async () => {
          const up = [];
          for (const [i, f] of adds.entries()) {
            const name = noticeFileName(f.name);
            await uploadNoticeFile(f, name, (p) => (msg.textContent = `파일 올리는 중 ${i + 1}/${adds.length}: ${f.name} ${Math.round(p * 100)}%`));
            up.push({ name, label: f.name.slice(-120), size: f.size });
          }
          msg.textContent = '';
          await call('notice_save', { id: n?.id ?? null, category: c.value, title: t.value, body: b.value, pinned: pin.checked, files: [...keep, ...up] },
            { key: 'notice_save' });
        }, true, saveErrorText).finally(() => {
          for (const x of ctrls) x.disabled = false;
        });
      }, 'btn primary sm'),
      button('취소', () => formBox.replaceChildren(), 'btn sm'),
    );
    f.append(row1, b, attach, row2);
    formBox.replaceChildren(f);
    t.focus();
  }

  async function run(fn, closeForm = false, errText = apiErrorText) {
    msg.textContent = '';
    try {
      await fn();
      if (closeForm) formBox.replaceChildren();
      await load();
    } catch (e) {
      msg.textContent = errText(e);
    }
  }

  async function load() {
    listBox.replaceChildren(el('p', 'nt-empty', '불러오는 중…'));
    try {
      list = await call('notices', {});
    } catch (e) {
      listBox.replaceChildren();
      msg.textContent = apiErrorText(e);
      return;
    }
    fillCats();
    draw();
    const top = list.reduce((m, n) => Math.max(m, Number(n.id) || 0), 0);
    markSeen(top, me?.name);
    onSeen();
  }

  q.addEventListener('input', draw);
  cat.addEventListener('change', draw);
  dlg.addEventListener('close', () => {
    dlg.remove();
    for (const p of blobs.values()) p.then((u) => URL.revokeObjectURL(u), () => {});
  });
  const body = el('div', 'dlg-body');
  body.append(msg, tools, formBox, listBox);
  dlg.append(head, body);
  document.body.append(dlg);
  dlg.showModal();
  load();
  return dlg;
}
