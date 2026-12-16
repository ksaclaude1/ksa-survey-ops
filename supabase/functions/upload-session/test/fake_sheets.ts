// 테스트·dev_server용 Sheets API v4 더블 하나(11차 시트 업로드 + 6차 D 시트 도시 읽기). 엔드포인트: 메타 GET ·
// values GET(탭 전체) · values:batchUpdate(칸 범위, USER_ENTERED). 다른 URL은 next로(보통
// FakeDrive.fetch — 토큰 교환도 거기서). Bearer 없으면 401.
// status를 403/404로 두면 모든 Sheets 요청이 그 상태로 실패한다(공유 안 함·없는 시트).
import type { FetchFn } from '../google_token.ts';

const BASE = 'https://sheets.googleapis.com/v4/spreadsheets/';

export class FakeSheets {
  tabs = new Map<string, { gid: number; values: unknown[][] }>();
  calls: string[] = []; // 'GET meta' · 'GET values <range>' · 'write <칸 수>'
  urls: string[] = []; // 받은 Sheets URL 그대로(쿼리 확인용)
  status = 200;
  // status 403일 때 실을 본문 — 실제 구글 오류 모양(reason은 details에).
  reason = 'PERMISSION_DENIED';

  sheetId: string;
  private next: FetchFn;

  // tabs를 주면 그 탭들로(gid 0, 100, …), 안 주면 '기존탭' 하나.
  constructor(sheetId: string, next: FetchFn, tabs?: Record<string, unknown[][]>) {
    this.sheetId = sheetId;
    this.next = next;
    if (!tabs) this.tabs.set('기존탭', { gid: 0, values: [['손대면 안 됨']] });
    else Object.entries(tabs).forEach(([title, values], i) => this.tabs.set(title, { gid: i * 100, values }));
  }

  fetch: FetchFn = async (url, init) => {
    const u = String(url);
    if (!u.startsWith(BASE)) return this.next(url, init);
    this.urls.push(u);
    if (!new Headers(init?.headers).get('Authorization')?.startsWith('Bearer ')) return Response.json({ error: { code: 401 } }, { status: 401 });
    if (this.status !== 200) return Response.json({ error: { status: 'PERMISSION_DENIED', message: 'x', details: [{ reason: this.reason }] } }, { status: this.status });
    const rest = u.slice(BASE.length);
    const id = decodeURIComponent(rest.split(/[/?:]/, 1)[0]);
    if (id !== this.sheetId) return Response.json({ error: { message: 'not found' } }, { status: 404 });
    const after = rest.slice(encodeURIComponent(id).length);
    const body = init?.body ? JSON.parse(String(init.body)) : null;

    const get = (init?.method ?? 'GET') === 'GET';
    if (get && (after === '' || after.startsWith('?'))) {
      this.calls.push('GET meta');
      return Response.json({ sheets: [...this.tabs].map(([title, t]) => ({ properties: { sheetId: t.gid, title } })) });
    }
    const read = get ? /^\/values\/([^?:]+)(\?.*)?$/.exec(after) : null;
    if (read) {
      const range = decodeURIComponent(read[1]);
      this.calls.push(`GET values ${range}`);
      const tab = this.tabs.get(unquote(range));
      if (!tab) return Response.json({ error: { message: 'range' } }, { status: 400 }); // 실제 구글도 없는 탭 범위는 400
      return Response.json({ range, majorDimension: 'ROWS', values: tab.values });
    }
    if (after === '/values:batchUpdate') {
      // 11차 [시트 업로드]: 칸 하나짜리 범위 여러 개('탭'!B7) — 표시값처럼 글자로 넣는다(다시 읽으면 같은 값)
      this.calls.push(`write ${body.data.length}`);
      if (body.valueInputOption !== 'USER_ENTERED') return Response.json({ error: { message: 'option' } }, { status: 400 });
      for (const { range, values } of body.data) {
        const m = /^(.*)!([A-Z]+)(\d+)$/.exec(range);
        const tab = m && this.tabs.get(unquote(m[1]));
        if (!m || !tab) return Response.json({ error: { message: 'range' } }, { status: 400 });
        const j = [...m[2]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
        const i = Number(m[3]) - 1;
        while (tab.values.length <= i) tab.values.push([]);
        const row = tab.values[i];
        while (row.length <= j) row.push('');
        row[j] = String(values[0][0]);
      }
      return Response.json({});
    }
    return Response.json({ error: { message: 'unexpected' } }, { status: 400 });
  };
}

// "'이름''s'" → "이름's" — 실제 Sheets처럼 따옴표로 감싼 A1 탭 이름만 받는다.
function unquote(range: string): string {
  const m = /^'((?:[^']|'')*)'$/.exec(range);
  return m ? m[1].replace(/''/g, "'") : `\u0000unquoted:${range}`;
}
