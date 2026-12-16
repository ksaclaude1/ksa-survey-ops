// RFC 4180 CSV 파서 — 순수 함수, DOM 없음. 입력은 이미 디코딩된 JS 문자열(호출자가 인코딩을 처리).

/**
 * CSV 텍스트를 행×열 문자열 배열로 바꾼다.
 * 따옴표로 감싼 칸 안의 쉼표·줄바꿈·이어진 ""(따옴표 리터럴)을 처리하고, CRLF·LF·단독 CR 줄바꿈을
 * 모두 받고, 맨 앞 BOM은 제거한다. 빈 문자열 입력 → [].
 */
export function parseCsv(text) {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const n = s.length;

  for (let i = 0; i < n; ) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += c;
        i += 1;
      }
      continue;
    }
    if (c === '"') {
      inQuotes = true;
      i += 1;
    } else if (c === ',') {
      row.push(field);
      field = '';
      i += 1;
    } else if (c === '\r' || c === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      i += c === '\r' && s[i + 1] === '\n' ? 2 : 1;
    } else {
      field += c;
      i += 1;
    }
  }
  // 줄바꿈으로 끝나지 않은 마지막 줄만 따로 붙인다(끝난 경우 중복 빈 행을 만들지 않음).
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
