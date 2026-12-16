// KSA Explorer drive area txt 읽기 — 순수 함수.
// [Polygon] 줄 = "위도 경도", [SelectedLinkOffsets] 줄 = "오프셋 위도 경도" 또는 "오프셋"만.
// 54차: 너그럽게 — 앞 BOM, 머리 대소문자·안쪽 빈칸([ Polygon ]·[SELECTEDLINKOFFSETS]), 단수 [SelectedLinkOffset], 탭·쉼표 구분.
//   [SelectedLinkOffsets] 머리가 없으면 오프셋 0개(빈 섹션을 아예 안 쓴 txt — 받는 쪽은 txt 없는 것처럼 매칭). [Polygon] 머리가 없으면 bad_txt.

const NUM = /^-?\d+(\.\d+)?$/;
const OFFSET = /^\d+$/;
const HEAD = { '[polygon]': 'poly', '[selectedlinkoffsets]': 'offs', '[selectedlinkoffset]': 'offs' };

/** @returns {{polygon: [number, number][], offsets: number[]}} polygon은 [lon, lat], offsets는 중복 없이 처음 나온 순서. */
export function parseKsaTxt(text) {
  const polygon = [];
  const offsets = [];
  const seen = new Set();
  let sec = null;
  let hasPoly = false;
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r?\n|\r/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      sec = HEAD[line.replace(/\s+/g, '').toLowerCase()] ?? 'other';
      if (sec === 'poly') hasPoly = true;
      continue;
    }
    const parts = line.split(/[\s,]+/).filter(Boolean);
    if (sec === 'poly') {
      if (parts.length < 2 || !NUM.test(parts[0]) || !NUM.test(parts[1])) throw new Error('bad_txt');
      polygon.push([Number(parts[1]), Number(parts[0])]);
    } else if (sec === 'offs') {
      if (!OFFSET.test(parts[0])) throw new Error('bad_txt');
      const o = Number(parts[0]);
      if (!seen.has(o)) {
        seen.add(o);
        offsets.push(o);
      }
    }
  }
  if (!hasPoly) throw new Error('bad_txt');
  return { polygon, offsets };
}

/**
 * txt 바이트 → {text, encoding}. BOM: EF BB BF = utf-8-bom(떼어 냄) · FF FE = utf-16le · FE FF = utf-16be.
 * BOM이 없으면 앞 4 KB에서 짝·홀 자리 NUL이 많으면(ASCII를 UTF-16으로 쓴 것) utf-16be/le, 아니면 UTF-8(fatal 아님) —
 * 잘못된 바이트가 있으면(예: Windows-1256 아랍어) encoding = 'not-utf-8'(글은 U+FFFD로 바뀐 채). 서버 drive.ts decodeTxt와 같은 규칙.
 * @param {Uint8Array} bytes
 */
export function decodeTxt(bytes) {
  const b = bytes;
  const dec = (enc, skip = 0) => new TextDecoder(enc, { ignoreBOM: true }).decode(b.subarray(skip));
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return { text: dec('utf-8', 3), encoding: 'utf-8-bom' };
  if (b[0] === 0xff && b[1] === 0xfe) return { text: dec('utf-16le', 2), encoding: 'utf-16le' };
  if (b[0] === 0xfe && b[1] === 0xff) return { text: dec('utf-16be', 2), encoding: 'utf-16be' };
  const n = Math.min(b.length, 4096) & ~1;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < n; i += 2) {
    if (b[i] === 0) even++;
    if (b[i + 1] === 0) odd++;
  }
  const half = n / 2;
  if (half && odd > half * 0.3 && even < half * 0.05) return { text: dec('utf-16le'), encoding: 'utf-16le' };
  if (half && even > half * 0.3 && odd < half * 0.05) return { text: dec('utf-16be'), encoding: 'utf-16be' };
  const text = dec('utf-8');
  return { text, encoding: text.includes('\uFFFD') ? 'not-utf-8' : 'utf-8' };
}

/** 형식이 틀린 txt를 사용자에게 보일 짧은 단서 — 첫 줄(보이는 글자 60자까지), 인코딩, 크기. 그 이상은 안 보인다. */
export function txtPreview(text, { encoding, bytes } = {}) {
  const first = String(text ?? '').split(/\r?\n|\r/).map((l) => l.replace(/[\p{C}]/gu, '').trim()).find(Boolean) ?? '';
  const chars = [...first];
  const shown = chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : first;
  const parts = [`첫 줄: '${shown}'`];
  if (encoding) parts.push(`인코딩 ${encoding}`);
  if (Number.isFinite(bytes)) parts.push(bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`);
  return parts.join(', ');
}

// float32로 줄인 뒤 소수 5자리 — KSA Explorer 실제 txt 좌표 표기와 글자까지 같다(float64 그대로면 15%쯤 끝자리가 1 다름).
const f5 = (v) => Math.fround(v).toFixed(5);

/**
 * txt를 안 올린 바운더리용 KSA txt — 폴리곤만. 모양은 KSA Explorer 실제 txt 그대로: 머리줄, CRLF, "위도 경도" 소수 5자리,
 * 닫힌 ring(끝 점 = 첫 점). 88차: 오프셋이 없으면 [SelectedLinkOffsets] 머리줄을 안 쓴다 — KSA Explorer(LoadAreaPolygon)는 머리줄만
 * 보여도 '링크 목록 있음'으로 보고 빈 목록(링크 0개)으로 연다(데스크톱 변환기 리버싱). 머리줄이 없으면 폴리곤 안 링크를 다시 고른다.
 * 엔진 링크 txt(ci/compute.py auto_txts — engine/autotxt.py polygon_lines)의 [Polygon]까지가 이것과 글자까지 같다(mapgeo boundaryTxtAuto가 본다).
 * 63차: offsets(선택) = [SelectedLinkOffsets]에 한 줄씩 쓸 링크 번호(메인 링크 묶음 — 폴리곤은 그 링크 점들의 볼록 껍질, 파일에만).
 * @param {[number, number][]} ring [lon, lat]
 * @param {number[]} [offsets]
 */
export function writeKsaTxt(ring, offsets = []) {
  const pts = ring.length && (ring[0][0] !== ring.at(-1)[0] || ring[0][1] !== ring.at(-1)[1]) ? [...ring, ring[0]] : ring;
  const links = offsets.length ? ['[SelectedLinkOffsets]', ...offsets.map(String)] : [];
  const lines = ['# KSA Explorer drive area v2', '[Polygon]', ...pts.map(([x, y]) => `${f5(y)} ${f5(x)}`), ...links];
  return lines.join('\r\n') + '\r\n';
}
