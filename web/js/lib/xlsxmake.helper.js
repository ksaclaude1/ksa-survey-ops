// 테스트·e2e 공용: 작은 진짜 .xlsx 만들기(엑셀처럼 deflate 압축 · sharedStrings · 날짜 = 일련번호). 76차 투입 계획표 모양(제다 시트) 픽스처.
// 배포에서 빠진다(*.helper.js).
import { crc32 } from './zip.js';

const enc = new TextEncoder();
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (i) => (i < 26 ? String.fromCharCode(65 + i) : `${String.fromCharCode(64 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`);

async function deflate(u8) {
  const s = new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** entries [{name, data: string}] → zip(deflate) 바이트. */
async function zipDeflate(entries) {
  const parts = [];
  const cens = [];
  let off = 0;
  for (const { name, data } of entries) {
    const n = enc.encode(name);
    const raw = enc.encode(data);
    const body = await deflate(raw);
    const crc = crc32(raw);
    const loc = new Uint8Array(30 + n.length);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, n.length, true);
    loc.set(n, 30);
    const cen = new Uint8Array(46 + n.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, n.length, true);
    cv.setUint32(42, off, true);
    cen.set(n, 46);
    parts.push(loc, body);
    cens.push(cen);
    off += loc.length + body.length;
  }
  const cenLen = cens.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cenLen, true);
  ev.setUint32(16, off, true);
  const out = new Uint8Array(off + cenLen + 22);
  let p = 0;
  for (const x of [...parts, ...cens, end]) {
    out.set(x, p);
    p += x.length;
  }
  return out;
}

/** sheets [{name, rows: 줄×칸(수 | 글 | '' | null)}] → .xlsx 바이트. 글은 sharedStrings로(엑셀처럼), 빈 칸은 스타일만 있는 <c/>. */
export async function makeXlsx(sheets) {
  const shared = [];
  const sIdx = new Map();
  const si = (s) => {
    if (!sIdx.has(s)) {
      sIdx.set(s, shared.length);
      shared.push(s);
    }
    return sIdx.get(s);
  };
  const sheetXml = (rows) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1"/><sheetData>${rows.map((r, i) =>
    `<row r="${i + 1}" spans="1:${Math.max(1, r.length)}">${r.map((v, j) => {
      const ref = `${colName(j)}${i + 1}`;
      if (v === '' || v == null) return `<c r="${ref}" s="1"/>`;
      if (typeof v === 'number') return `<c r="${ref}" s="2"><v>${v}</v></c>`;
      return `<c r="${ref}" t="s"><v>${si(v)}</v></c>`;
    }).join('')}</row>`).join('')}</sheetData></worksheet>`;
  const files = sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.rows) }));
  return zipDeflate([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>` },
    ...files,
    { name: 'xl/sharedStrings.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join('')}</sst>` },
  ]);
}

// 제다 시트 모양: 46339 = 2026-11-13(금) … 46370 = 2026-12-14. 주말(금·토)은 빈 칸.
export const JEDDAH_FROM = 46339;
const NAMES = ['맹수영', '최호진', '정범구', '이광수', '김봉근', '배준호', '우스만', '말릭1', '말릭2'];

/** 제다 모양 줄×칸: 맹수영 = 메인도로만, 최호진 = 골목길만, 정범구 = 11/24부터(도착 뒤) 골목길, 나머지 = 골목길·메인도로 섞어. 그 아래 빈 줄 + 인원·명단(무시할 것). */
export function jeddahRows() {
  const n = 32;
  const head = ['', ...Array.from({ length: n }, (_, j) => JEDDAH_FROM + j)];
  const wd = (j) => new Date(Date.UTC(1899, 11, 30) + (JEDDAH_FROM + j) * 86_400_000).getUTCDay(); // 0 일 … 5 금 6 토
  const rows = [head];
  NAMES.forEach((name, i) => {
    const r = [name];
    for (let j = 0; j < n; j++) {
      if (wd(j) === 5 || wd(j) === 6) r.push('');
      else if (j === 0) r.push('제다도착');
      else if (j === 1) r.push('출발준비');
      else if (name === '맹수영') r.push('주요도로');
      else if (name === '최호진') r.push('골목길');
      else if (name === '정범구') r.push(j < 11 ? '한국출발' : '골목길');
      else r.push((i + j) % 3 === 0 ? '주요도로' : '골목길');
    }
    rows.push(r);
  });
  rows.push([]);
  rows.push(['인원', ...Array.from({ length: n }, () => 9)]);
  rows.push(['맹', '주요도로', '골목길']); // 짧은 이름 명단 — 무시
  return rows;
}

/** 제다투입인원.xlsx 모양 전체(Sheet1 합계 · 제다 · Sheet2). */
export const jeddahXlsx = () => makeXlsx([
  { name: 'Sheet1', rows: [['합계', 1, 2], ['x', 3]] },
  { name: '제다', rows: jeddahRows() },
  { name: 'Sheet2', rows: [] },
]);
