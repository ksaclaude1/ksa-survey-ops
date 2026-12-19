// 테스트용 Drive API v3 더블. drive.ts가 쓰는 엔드포인트만 메모리 Map 위에 구현한다.
import { createHash } from 'node:crypto';
import type { FetchFn } from '../google_token.ts';

type FileRecord = {
  id: string;
  name: string;
  parent: string;
  mimeType: string;
  trashed: boolean;
  createdTime: string;
  modifiedTime?: string; // 조각 업로드로 내용이 들어올 때만(installer_info의 '올린 날짜')
  md5?: string;
  size?: string;
  content?: string;
  appProperties?: Record<string, string>;
};

const FOLDER_MIME = 'application/vnd.google-apps.folder';

function json(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function md5Of(content: string): string {
  return createHash('md5').update(content).digest('hex');
}

// 실제 Drive가 보고하는 size는 UTF-8 바이트 수다 — JS 문자열 .length(UTF-16 코드유닛)와 다르다(한글 등 비ASCII에서 차이 남).
function byteLength(content: string): number {
  return Buffer.byteLength(content, 'utf8');
}

export class FakeDrive {
  files = new Map<string, FileRecord>();
  // headers도 담아 둔다 — assets.ts가 세션 시작 요청에 실은 Origin 헤더를 테스트가 확인할 수 있게.
  calls: { method: string; url: string; headers: Headers }[] = [];
  quota = false;
  tokenFails = false;
  accessToken = 'fake-access-token';
  // 한 "페이지"에 내려줄 최대 개수. 기본은 무제한(요청 pageSize를 그대로 따름) — 테스트에서 줄여서
  // listTree의 nextPageToken 따라가기 경로를 실제로 타게 만들 수 있다.
  pageSize = Number.POSITIVE_INFINITY;
  // 켜면 DELETE가 500으로 실패한다 — 정리 실패가 업로드를 막지 않는지 보는 테스트용.
  failDeletes = false;
  // 켜면 이름 바꾸기·휴지통 PATCH가 500으로 실패한다 — city_rename·city_delete의 Drive 실패 경로 테스트용.
  failRenames = false;
  failTrash = false;
  // GET files/{id}?fields=id(메타 조회)를 이 상태·이유로 실패시킨다 — drive.ts visible()의 403 appNotAuthorizedToFile 등.
  metaErrors = new Map<string, { status: number; reason: string }>();
  // 검색 결과에 parents를 안 싣는 폴더 id(부모가 없거나 앱에 안 보이는 경우의 실제 Drive 응답).
  noParents = new Set<string>();
  // keepForever를 건 리비전 `${fileId}/${revId}`. head 리비전 id는 내용 md5에서 나온다(r-{md5}). failRevisions면 500.
  keptRevisions: string[] = [];
  failRevisions = false;
  // 52차: 내용 받기(alt=media)를 그 파일 id에서 times번 이 상태·이유로 실패시킨다(429·403 rateLimit·500 — drive.ts 다시 시도).
  mediaErrors = new Map<string, { status: number; reason: string; times: number }>();
  // 재개형 세션(upload_id → 받은 바이트). 실제 Drive처럼 Content-Range 조각을 받아 308(Range)/200을 낸다.
  // expireUploads()는 모든 세션을 잊는다 — 이후 그 주소 PUT은 404(실제 Drive의 만료된 세션).
  uploads = new Map<string, { target: string; total: number; parts: Uint8Array[]; received: number }>();
  expireUploads(): void {
    this.uploads.clear();
  }

  private nextId = 1;
  private id(prefix: string): string {
    return `${prefix}${this.nextId++}`;
  }

  seedFolder(id: string, name: string, parent: string, createdTime = new Date(0).toISOString()): void {
    this.files.set(id, { id, name, parent, mimeType: FOLDER_MIME, trashed: false, createdTime });
  }

  seedFile(
    id: string,
    name: string,
    parent: string,
    opts: { md5?: string; size?: number; content?: string; bytes?: Uint8Array; appProperties?: Record<string, string> } = {},
  ): void {
    if (opts.bytes) {
      // 바이너리(SHP 등) — 업로드로 받은 것처럼 latin1 문자열 + octet-stream(getMedia가 바이트로 돌려준다).
      this.files.set(id, { id, name, parent, mimeType: 'text/plain', trashed: false, createdTime: new Date(0).toISOString() });
      this.finishResumableBytes(id, opts.bytes);
      return;
    }
    const content = opts.content;
    this.files.set(id, {
      id,
      name,
      parent,
      mimeType: 'text/plain',
      trashed: false,
      createdTime: new Date(0).toISOString(),
      md5: opts.md5 ?? (content !== undefined ? md5Of(content) : undefined),
      size: opts.size !== undefined ? String(opts.size) : content !== undefined ? String(byteLength(content)) : undefined,
      content,
      appProperties: opts.appProperties,
    });
  }

  // drive.ts/google_token.ts에 FetchFn으로 그대로 넘긴다. typeof fetch 전체 시그니처(Request 입력 포함)와
  // 구조적으로 맞춰야 handler.ts 등에서 FetchFn 매개변수로 바로 넘길 때 타입 오류가 나지 않는다.
  fetch: FetchFn = async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    const method = init?.method ?? 'GET';
    this.calls.push({ method, url: u, headers: new Headers(init?.headers) });

    if (u.startsWith('https://oauth2.googleapis.com/token')) return this.tokenResponse();

    const auth = new Headers(init?.headers).get('Authorization');
    if (auth !== `Bearer ${this.accessToken}`) return json(401, { error: { message: 'invalid credentials' } });

    // 실제 Drive는 쓰기(POST/PATCH)에서만 용량 초과를 낸다 — 검색(GET)·삭제(DELETE)는 영향 없다.
    if (this.quota && (method === 'POST' || method === 'PATCH')) {
      return json(403, { error: { errors: [{ reason: 'storageQuotaExceeded' }], message: 'storageQuotaExceeded' } });
    }

    const parsed = new URL(u);
    const bodyText = typeof init?.body === 'string' ? init.body : '';

    if (parsed.pathname === '/drive/v3/files' && method === 'GET') return this.search(parsed.searchParams);
    if (parsed.pathname === '/drive/v3/files' && method === 'POST') return this.create(bodyText);

    const copyMatch = parsed.pathname.match(/^\/drive\/v3\/files\/([^/]+)\/copy$/);
    if (copyMatch && method === 'POST') return this.copy(decodeURIComponent(copyMatch[1]), bodyText);

    const fileMatch = parsed.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch && method === 'DELETE') return this.remove(decodeURIComponent(fileMatch[1]));
    if (fileMatch && method === 'PATCH') return this.patchMetadata(decodeURIComponent(fileMatch[1]), bodyText, parsed.searchParams);
    if (fileMatch && method === 'GET' && parsed.searchParams.get('fields')?.startsWith('id,name,parents')) {
      // 12-19 meta(): 휴지통 것도 돌려준다(실제 Drive처럼). 없는 id = 404.
      const f = this.files.get(decodeURIComponent(fileMatch[1]));
      if (!f) return json(404, { error: { message: 'not found' } });
      return json(200, { id: f.id, name: f.name, parents: this.noParents.has(f.id) ? undefined : [f.parent], trashed: f.trashed, size: f.size, mimeType: f.mimeType });
    }
    if (fileMatch && method === 'GET' && parsed.searchParams.get('alt') === 'media') {
      return this.getMedia(decodeURIComponent(fileMatch[1]), new Headers(init?.headers).get('Range'));
    }
    if (fileMatch && method === 'GET' && parsed.searchParams.get('fields') === 'id') {
      const err = this.metaErrors.get(decodeURIComponent(fileMatch[1]));
      if (err) return json(err.status, { error: { errors: [{ reason: err.reason }], message: err.reason } });
      const f = this.files.get(decodeURIComponent(fileMatch[1])); // 없는 id = 앱에 안 보이는 것(drive.file) — 404
      return f && !f.trashed ? json(200, { id: f.id }) : json(404, { error: { message: 'not found' } });
    }
    if (fileMatch && method === 'GET' && parsed.searchParams.get('fields') === 'headRevisionId') {
      const f = this.files.get(decodeURIComponent(fileMatch[1]));
      if (!f) return json(404, { error: { message: 'not found' } });
      return json(200, f.md5 ? { headRevisionId: `r-${f.md5}` } : {});
    }
    const revMatch = parsed.pathname.match(/^\/drive\/v3\/files\/([^/]+)\/revisions\/([^/]+)$/);
    if (revMatch && method === 'PATCH') {
      if (this.failRevisions) return json(500, { error: { message: 'backendError' } });
      const [fileId, rev] = [decodeURIComponent(revMatch[1]), decodeURIComponent(revMatch[2])];
      if (JSON.parse(bodyText).keepForever === true) this.keptRevisions.push(`${fileId}/${rev}`);
      return json(200, { id: rev });
    }

    if (parsed.pathname === '/upload/drive/v3/files' && method === 'POST' && parsed.searchParams.get('uploadType') === 'multipart') {
      return this.multipartCreate(bodyText, init);
    }

    const uploadMatch = parsed.pathname.match(/^\/upload\/drive\/v3\/files\/([^/]+)$/);
    if (uploadMatch && method === 'PATCH') {
      const uploadType = parsed.searchParams.get('uploadType');
      const id = decodeURIComponent(uploadMatch[1]);
      if (uploadType === 'resumable') return this.startResumable(id, u, new Headers(init?.headers));
      if (uploadType === 'media') return this.writeMedia(id, bodyText);
    }

    const target = parsed.searchParams.get('target');
    const range = new Headers(init?.headers).get('Content-Range');
    if (target && method === 'PUT' && range) return this.putRange(parsed.searchParams.get('upload_id'), range, init?.body);
    // 웹 가져오기(dev_server 프록시)는 SHP/DBF 바이트를 그대로 보낸다 — md5·크기는 그 바이트로 (실제 Drive처럼).
    if (target && method === 'PUT' && init?.body instanceof Uint8Array) return this.finishResumableBytes(target, init.body);
    if (target && method === 'PUT') return this.finishResumable(target, bodyText);

    return json(404, { error: { message: `FakeDrive: no route for ${method} ${u}` } });
  };

  private tokenResponse(): Response {
    if (this.tokenFails) return json(400, { error: 'invalid_grant' });
    return json(200, { access_token: this.accessToken, expires_in: 3600 });
  }

  private visible(): FileRecord[] {
    return [...this.files.values()].filter((f) => !f.trashed);
  }

  private search(params: URLSearchParams): Response {
    const q = params.get('q') ?? '';
    const name = unescapeQ(q.match(/name='((?:[^'\\]|\\.)*)'/)?.[1]);
    // ('a' in parents or 'b' in parents)처럼 여럿일 수 있다 — 하나라도 맞으면(drive.ts findFolders). 없으면 어디든.
    const parents = [...q.matchAll(/'((?:[^'\\]|\\.)*)' in parents/g)].map((m) => unescapeQ(m[1])!);
    const folderOnly = q.includes(`mimeType='${FOLDER_MIME}'`);
    const nonFolderOnly = q.includes(`mimeType!='${FOLDER_MIME}'`);

    let matches = this.visible();
    if (parents.length) matches = matches.filter((f) => parents.includes(f.parent));
    if (name !== undefined) matches = matches.filter((f) => f.name === name);
    const contains = unescapeQ(q.match(/name contains '((?:[^'\\]|\\.)*)'/)?.[1]); // 12-19 searchByName
    if (contains !== undefined) matches = matches.filter((f) => f.name.includes(contains));
    if (folderOnly) matches = matches.filter((f) => f.mimeType === FOLDER_MIME);
    if (nonFolderOnly) matches = matches.filter((f) => f.mimeType !== FOLDER_MIME);
    if (params.get('orderBy') === 'createdTime') {
      matches = [...matches].sort((a, b) => a.createdTime.localeCompare(b.createdTime));
    }

    const requested = Number(params.get('pageSize') ?? matches.length) || matches.length;
    const effectivePageSize = Math.max(1, Math.min(requested, this.pageSize));
    const start = Number(params.get('pageToken') ?? 0);
    const page = matches.slice(start, start + effectivePageSize);
    const nextPageToken = start + effectivePageSize < matches.length ? String(start + effectivePageSize) : undefined;

    const files = page.map((f) => ({
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      ...(this.noParents.has(f.id) ? {} : { parents: [f.parent] }),
      createdTime: f.createdTime,
      md5Checksum: f.md5,
      size: f.size,
      modifiedTime: f.modifiedTime,
      appProperties: f.appProperties,
    }));
    return json(200, nextPageToken !== undefined ? { files, nextPageToken } : { files });
  }

  // 메타데이터만으로 만든다: mimeType이 폴더면 폴더, 없으면 내용 없는 파일(자리표시 — md5·size 없음).
  private create(bodyText: string): Response {
    const { name, parents, mimeType, appProperties } = JSON.parse(bodyText) as {
      name: string;
      parents: string[];
      mimeType?: string;
      appProperties?: Record<string, string>;
    };
    const id = this.id(mimeType === FOLDER_MIME ? 'folder' : 'file');
    this.files.set(id, {
      id,
      name,
      parent: parents[0],
      mimeType: mimeType ?? 'application/octet-stream',
      trashed: false,
      createdTime: new Date().toISOString(),
      appProperties,
    });
    return json(200, { id });
  }

  // 실제 Drive처럼 appProperties는 키 단위로 합친다. name·trashed는 있으면 그 값으로(files.update).
  private patchMetadata(id: string, bodyText: string, params?: URLSearchParams): Response {
    const f = this.files.get(id);
    if (!f) return json(404, { error: { message: 'not found' } });
    const { appProperties, name, trashed } = JSON.parse(bodyText) as {
      appProperties?: Record<string, string>;
      name?: string;
      trashed?: boolean;
    };
    if ((name !== undefined && this.failRenames) || (trashed !== undefined && this.failTrash)) {
      return json(500, { error: { message: 'backendError' } });
    }
    if (appProperties) f.appProperties = { ...f.appProperties, ...appProperties };
    const add = params?.get('addParents'); // 12-19 move(): 부모는 하나만 모델링 — removeParents가 지금 부모와 맞아야 옮긴다
    if (add) {
      if (params?.get('removeParents') !== f.parent) return json(400, { error: { message: 'badParents' } });
      f.parent = add;
    }
    if (name !== undefined) f.name = name;
    if (trashed !== undefined) f.trashed = trashed;
    return json(200, { id });
  }

  private copy(sourceId: string, bodyText: string): Response {
    const source = this.files.get(sourceId);
    if (!source) return json(404, { error: { message: 'not found' } });
    const { name, parents } = JSON.parse(bodyText) as { name: string; parents: string[] };
    const id = this.id('copy');
    this.files.set(id, { ...source, id, name, parent: parents[0], createdTime: new Date().toISOString() });
    return json(200, { id });
  }

  // 실제 Drive처럼 폴더를 지우면 그 안의 것도 모두 지운다.
  private remove(id: string): Response {
    if (this.failDeletes) return json(500, { error: { message: 'backendError' } });
    const doomed = [id];
    for (let i = 0; i < doomed.length; i++) {
      for (const f of this.files.values()) if (f.parent === doomed[i]) doomed.push(f.id);
    }
    for (const d of doomed) this.files.delete(d);
    return new Response(null, { status: 204 });
  }

  private getMedia(id: string, range: string | null = null): Response {
    const err = this.mediaErrors.get(id);
    if (err && err.times-- > 0) return json(err.status, { error: { errors: [{ reason: err.reason }], message: err.reason } });
    const f = this.files.get(id);
    if (!f) return json(404, { error: { message: 'not found' } });
    // 업로드로 받은 바이너리는 latin1 문자열로 들고 있다 — 그대로 바이트로(UTF-8로 다시 인코딩하면 깨진다).
    const bytes = f.mimeType === 'application/octet-stream' ? Uint8Array.from(f.content ?? '', (c) => c.charCodeAt(0)) : new TextEncoder().encode(f.content ?? '');
    // 30차: `bytes=a-b`(포함) → 206 그 조각(실제 Drive처럼 끝이 넘치면 파일 끝까지).
    const m = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
    if (m) return new Response(bytes.slice(Number(m[1]), Number(m[2]) + 1), { status: 206 });
    return new Response(bytes, { status: 200 });
  }

  // 실제 Drive 세션 URI 대신, PUT에서 되찾아올 수 있게 upload_id에 대상 파일 id를 담아 둔다.
  private startResumable(id: string, requestUrl: string, headers: Headers): Response {
    if (!this.files.has(id)) return json(404, { error: { message: 'not found' } });
    const base = requestUrl.split('?')[0];
    const uploadId = this.id('up');
    this.uploads.set(uploadId, { target: id, total: Number(headers.get('X-Upload-Content-Length') ?? -1), parts: [], received: 0 });
    const location = `${base}?uploadType=resumable&upload_id=${uploadId}&target=${id}`;
    return new Response(null, { status: 200, headers: { Location: location } });
  }

  // `bytes */T` = 상태 질의, `bytes a-b/T` = 조각. 이미 받은 데와 겹치는 앞부분은 버린다(응답이 사라진 조각 재전송).
  private putRange(uploadId: string | null, range: string, body: unknown): Response {
    const s = uploadId ? this.uploads.get(uploadId) : undefined;
    if (!s) return json(404, { error: { message: 'not found' } });
    // 실제 Drive: 본문 없는(Content-Length 없는) PUT은 411 — 상태 질의도 빈 본문을 실어야 한다.
    if (!(body instanceof Uint8Array)) return json(411, { error: { message: 'length required' } });
    const bytes = body;
    const status = range.match(/^bytes \*\/(\d+)$/);
    const part = range.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    if (status) {
      if (Number(status[1]) !== s.total) return json(400, { error: { message: 'bad range' } });
    } else if (part) {
      const [a, b, total] = [Number(part[1]), Number(part[2]), Number(part[3])];
      if (total !== s.total || b - a + 1 !== bytes.length || a > s.received || b >= total) return json(400, { error: { message: 'bad range' } });
      if (b + 1 > s.received) {
        s.parts.push(bytes.slice(s.received - a));
        s.received = b + 1;
      }
    } else {
      return json(400, { error: { message: 'bad range' } });
    }
    if (s.received === s.total) {
      const f = this.files.get(s.target);
      if (!f) return json(404, { error: { message: 'not found' } });
      if (s.parts.length) {
        const all = new Uint8Array(s.total);
        let at = 0;
        for (const p of s.parts) all.set(p, (at += p.length) - p.length);
        this.finishResumableBytes(s.target, all);
      }
      s.parts = [];
      return json(200, { id: f.id, md5Checksum: f.md5, size: f.size });
    }
    const headers: Record<string, string> = s.received ? { Range: `bytes=0-${s.received - 1}` } : {};
    return new Response(null, { status: 308, headers });
  }

  private finishResumable(targetId: string, content: string): Response {
    const f = this.files.get(targetId);
    if (!f) return json(404, { error: { message: 'not found' } });
    f.mimeType = 'text/plain';
    return this.writeContent(f, content);
  }

  private finishResumableBytes(targetId: string, bytes: Uint8Array): Response {
    const f = this.files.get(targetId);
    if (!f) return json(404, { error: { message: 'not found' } });
    f.mimeType = 'application/octet-stream';
    f.modifiedTime = new Date().toISOString();
    f.content = Buffer.from(bytes).toString('latin1');
    f.size = String(bytes.length);
    f.md5 = createHash('md5').update(bytes).digest('hex');
    return json(200, { id: f.id, md5Checksum: f.md5, size: f.size });
  }

  private writeMedia(id: string, content: string): Response {
    const f = this.files.get(id);
    if (!f) return json(404, { error: { message: 'not found' } });
    return this.writeContent(f, content);
  }

  private writeContent(f: FileRecord, content: string): Response {
    f.content = content;
    f.size = String(byteLength(content));
    f.md5 = md5Of(content);
    return json(200, { id: f.id, md5Checksum: f.md5, size: f.size });
  }

  private async multipartCreate(bodyText: string, init?: RequestInit): Promise<Response> {
    const contentType = new Headers(init?.headers).get('Content-Type') ?? '';
    const boundary = contentType.match(/boundary=([^;]+)/)?.[1] ?? '';
    const parts = bodyText.split(`--${boundary}`).filter((p) => p.trim() && p.trim() !== '--');
    const meta = JSON.parse(parts[0].slice(parts[0].indexOf('\r\n\r\n') + 4).trim()) as { name: string; parents: string[] };
    const content = parts[1].slice(parts[1].indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
    const id = this.id('file');
    this.files.set(id, {
      id,
      name: meta.name,
      parent: meta.parents[0],
      mimeType: 'text/plain',
      trashed: false,
      createdTime: new Date().toISOString(),
    });
    return this.writeContent(this.files.get(id)!, content);
  }
}

function unescapeQ(s: string | undefined): string | undefined {
  return s === undefined ? undefined : s.replace(/\\(.)/g, '$1');
}
