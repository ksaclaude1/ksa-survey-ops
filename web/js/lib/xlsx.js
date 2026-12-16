// 76차: 아주 작은 .xlsx 읽기 — SheetJS CDN 대신(71차 계획표·76차 투입 계획표). zip 중앙 목록 → 항목(저장 0 · deflate 8 = DecompressionStream
// 'deflate-raw') → workbook.xml(시트 이름·순서) · rels(시트 파일) · sharedStrings · 시트 XML을 정규식으로. 브라우저·node 둘 다(DOMParser 안 씀).
// 결과 = [{name, rows}] — rows = 줄×칸(SheetJS sheet_to_json header:1 raw:true defval:''와 같은 모양): 수 = number(날짜도 엑셀 일련번호 그대로),
// 글 = string, 참/거짓 = boolean, 빈 칸 = ''. 줄 끝 빈 칸은 없다(짧은 줄).
// ponytail: .xls(옛 BIFF)·암호 걸린 파일·zip64(4 GB 넘는 파일)는 못 읽는다 — Error('xlsx_format'). 계획표는 수십 KB라 충분.

import { parseCsv } from './csv.js';

const td = new TextDecoder();

function entries(u8) {
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let end = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65_535); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('xlsx_format');
  const n = v.getUint16(end + 10, true);
  let p = v.getUint32(end + 16, true);
  const out = new Map();
  for (let k = 0; k < n; k++) {
    if (p + 46 > u8.length || v.getUint32(p, true) !== 0x02014b50) throw new Error('xlsx_format');
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extra = v.getUint16(p + 30, true);
    const comment = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = td.decode(u8.subarray(p + 46, p + 46 + nameLen));
    if (flags & 1) throw new Error('xlsx_format'); // 암호
    const lh = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    out.set(name.replace(/^\//, ''), { method, data: u8.subarray(lh, lh + size) });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

async function inflate(e) {
  if (e.method === 0) return e.data;
  if (e.method !== 8) throw new Error('xlsx_format');
  const s = new Blob([e.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unesc = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
  if (e[0] !== '#') return ENT[e.toLowerCase()] ?? m;
  const c = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return Number.isFinite(c) ? String.fromCodePoint(c) : m;
});
const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(tag);
  return m ? unesc(m[2] ?? m[3]) : null;
};
/** <si>·<is> 안의 글 — <t> 조각들을 이어 붙인다(<rPh> 읽는 법 표기는 뺀다). */
const runText = (xml) => [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)].map((m) => unesc(m[1] ?? '')).join('');

/** 'AG12' → 칸 번호(0부터). */
export function colIndex(ref) {
  let c = 0;
  for (const ch of /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() ?? '') c = c * 26 + ch.charCodeAt(0) - 64;
  return c - 1;
}

function sheetRows(xml, shared) {
  const rows = [];
  for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rn = Number(attr(rm[1], 'r'));
    const r = rn >= 1 ? rn - 1 : rows.length;
    const row = [];
    let next = 0;
    for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(cm[1], 'r');
      const c = ref ? colIndex(ref) : next;
      next = c + 1;
      const t = attr(cm[1], 't') ?? 'n';
      const inner = cm[2] ?? '';
      const raw = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let val = '';
      if (t === 'inlineStr') val = runText(/<is>([\s\S]*?)<\/is>/.exec(inner)?.[1] ?? '');
      else if (raw == null) continue;
      else if (t === 's') val = shared[Number(raw)] ?? '';
      else if (t === 'b') val = raw.trim() === '1';
      else if (t === 'str' || t === 'e' || t === 'd') val = unesc(raw);
      else {
        const x = Number(raw);
        val = Number.isFinite(x) ? x : unesc(raw);
      }
      while (row.length < c) row.push('');
      row[c] = val;
    }
    while (rows.length < r) rows.push([]);
    rows[r] = row;
  }
  return rows;
}

/** .xlsx 바이트(ArrayBuffer | Uint8Array) → [{name, rows}] 통합 문서 순서. zip이 아니거나 통합 문서가 없으면 Error('xlsx_format'). */
export async function readXlsx(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const zip = entries(u8);
  const text = async (path) => {
    const e = zip.get(path);
    return e ? td.decode(await inflate(e)) : null;
  };
  const wb = await text('xl/workbook.xml');
  if (wb == null) throw new Error('xlsx_format');
  const rels = new Map();
  for (const m of (await text('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b[^>]*>/g)) rels.set(attr(m[0], 'Id'), attr(m[0], 'Target'));
  const shared = [...(await text('xl/sharedStrings.xml') ?? '').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\s*\/>/g)].map((m) => runText(m[1] ?? ''));
  const out = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const target = rels.get(attr(m[0], 'r:id')) ?? '';
    const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`.replace(/\/\.\//g, '/');
    const xml = await text(path);
    out.push({ name: attr(m[0], 'name') ?? '', rows: xml == null ? [] : sheetRows(xml, shared) });
  }
  return out;
}

/** 올린 파일(이름 + 바이트) → [{name, rows}]. .csv = UTF-8(깨지면 EUC-KR — 한글 엑셀이 저장한 CSV) 한 시트, .xlsx = readXlsx.
 * .xls(옛 엑셀)는 Error('xlsx_xls'), 읽지 못하면 Error('xlsx_format'). */
export async function readSheetsFrom(name, buf) {
  if (/\.csv$/i.test(name)) {
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      text = new TextDecoder('euc-kr').decode(buf);
    }
    return [{ name, rows: parseCsv(text) }];
  }
  if (/\.xls$/i.test(name)) throw new Error('xlsx_xls');
  return readXlsx(buf);
}
