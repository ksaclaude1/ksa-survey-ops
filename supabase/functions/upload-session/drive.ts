// Google Drive API v3 위의 Storage 구현. 저장소를 다른 곳으로 바꿀 땐 이 Storage 인터페이스만 다시 구현한다.
import { HttpError } from './errors.ts';
import { getAccessToken, tokenExpiresInSeconds, type FetchFn, type Logger } from './google_token.ts';
import type { Env } from './auth.ts';
import { ROOT, SYSTEM_DIR, SYSTEM_MOVED } from './paths.ts';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

// declared·replacements·pending·issued = sessions가 appProperties에 적어 둔 선언 크기·교체 횟수·마지막으로 청한 md5·
// 업로드 URL 발급 횟수(하루 상한 계산용). 없으면 0 / 0 / '' / 0.
export type DriveFile = {
  id: string;
  md5: string;
  size: number;
  declared: number;
  replacements: number;
  pending: string;
  issued: number;
  modified?: string; // modifiedTime(ISO) — 업로더 exe '올린 날짜'(installer_info). Drive가 안 주면 없음.
};

type RawFile = {
  id: string;
  md5Checksum?: string;
  size?: string;
  modifiedTime?: string;
  appProperties?: { declared?: string; replacements?: string; pending?: string; issued?: string };
};
const FILE_FIELDS = 'id,md5Checksum,size,modifiedTime,appProperties';

export interface Storage {
  ensurePath(names: string[]): Promise<string>;
  findPath(names: string[]): Promise<string | null>;
  // 14차: 그 이름의 폴더 id들(가장 먼저 만들어진 것부터, 최대 10) — parents가 있으면 그 밑만. [설정] Drive 폴더 상태용.
  findFolders(name: string, parents?: string[]): Promise<string[]>;
  // 이름으로 어디서든 찾은 최상위 후보(부모가 root·sys이거나 앱에 안 보이는 폴더) — top()과 [설정] 상태가 같이 쓴다.
  topCandidates(name: string, root: string, sys: string[]): Promise<string[]>;
  findFile(parent: string, name: string): Promise<DriveFile | null>;
  // 내용 없이 이름·선언 크기만 있는 파일(자리표시)을 만든다. 업로드 전에도 하루 상한에 잡히게 하려는 것.
  // 곧 URL 하나를 내줄 것이라 발급 횟수는 1로 시작한다.
  createPlaceholder(parent: string, name: string, declared: number): Promise<string>;
  setDeclared(fileId: string, declared: number, replacements: number, pending: string, issued: number): Promise<void>;
  // origin이 있으면 세션 시작 요청에 Origin 헤더를 실어 보낸다 — 구글이 그 Origin으로 시작한 재개형 세션엔
  // 브라우저의 뒤이은 PUT에 CORS 헤더를 붙여 준다(assets.ts: 화면에서 직접 올리는 바운더리·링크 SHP).
  startUpload(fileId: string, size: number, origin?: string): Promise<string>;
  // 지금 내용(head 리비전)을 keepForever로 — 교체해도 Drive가 약 30일 뒤 옛 리비전을 자동으로 지우지 않게([조사DB 수정]).
  keepHeadRevision(fileId: string): Promise<void>;
  // 재개형 세션 주소(startUpload가 낸 것)로 조각 하나를 PUT한다(asset_chunk — 브라우저가 Drive로 직접 못 가서 함수가 중계).
  // start = -1이면 본문 없는 상태 질의(`bytes */total`). 308 → {next}, 200/201 → {done, md5}, 404/410(세션 만료) → 409 stale.
  putChunk(url: string, start: number, bytes: Uint8Array<ArrayBuffer>, total: number): Promise<{ next: number } | { done: true; md5: string | null }>;
  listTree(folderId: string): Promise<Map<string, DriveFile>>;
  // 21차 리뷰 M2: 폴더 바로 밑 파일 전부(같은 이름 여럿도 다, 먼저 만든 것부터) — listTree는 같은 이름을 하나로 줄인다.
  listFiles(folderId: string): Promise<(DriveFile & { name: string })[]>;
  putSmall(parent: string, name: string, body: string): Promise<void>;
  copy(fileId: string, parent: string, name: string): Promise<void>;
  remove(fileId: string): Promise<void>;
  // 바로 밑 하위 폴더만(파일은 빼고). 계산용/rst 날짜 폴더 정리용.
  listChildren(folderId: string): Promise<{ id: string; name: string }[]>;
  // 폴더를 안의 것까지 통째로 지운다(Drive의 files.delete는 폴더면 하위도 지운다).
  removeFolder(folderId: string): Promise<void>;
  getText(fileId: string): Promise<string>;
  // 내용 바이트 그대로(alt=media) — 본문은 스트림이라 메모리에 다 올리지 않고 화면으로 흘려보낸다(asset_get, 5차 B).
  // range = [첫 바이트, 끝 바이트](포함) — 30차 ETC 병합본 조각 받기(HTTP Range, Drive 206).
  getBytes(fileId: string, range?: [number, number]): Promise<ReadableStream<Uint8Array> | null>;
  // 이름만 바꾼다(files.update name) — id·부모·내용은 그대로. 도시 이름 바꾸기(city_rename)의 바운더리·링크 폴더용.
  rename(fileId: string, name: string): Promise<void>;
  // 휴지통으로(files.update trashed=true) — 영구 삭제가 아니라 30일 안에 Drive에서 되살릴 수 있다(city_delete).
  trash(fileId: string): Promise<void>;
  // 12-19 비서 Drive 바꾸기: 휴지통에서 꺼내기 · 다른 폴더로 옮기기 · 메타(없거나 앱에 안 보이면 null) · 이름에 글자가 든 것(휴지통 제외).
  untrash(fileId: string): Promise<void>;
  move(fileId: string, fromParent: string, toParent: string): Promise<void>;
  meta(fileId: string): Promise<{ id: string; name: string; parents: string[]; trashed: boolean; size: number; folder: boolean } | null>;
  searchByName(name: string, limit: number): Promise<{ id: string; name: string }[]>;
  // download_list(Task 22a)가 exe에 그대로 넘길 토큰·남은 유효시간(초)(drive.file 범위, 기존 getAccessToken 값).
  // 토큰 값 자체는 어디에도 로그하지 않는다 (S7).
  accessToken(): Promise<{ token: string; expiresIn: number }>;
}

// listTree 결과를 rel 소문자 키로 다시 묶는다(같은 키면 먼저 온 = 가장 먼저 만들어진 것). Windows 디스크(Plan 4)에선
// 대소문자만 다른 이름이 같은 파일이라, sessions·complete의 대조·교체는 이 키로 해 대소문자 쌍둥이를 만들지 않는다.
export function foldTree(tree: Map<string, DriveFile>): Map<string, DriveFile> {
  const folded = new Map<string, DriveFile>();
  for (const [rel, f] of tree) {
    const key = rel.toLowerCase();
    if (!folded.has(key)) folded.set(key, f);
  }
  return folded;
}

export type TxtEncoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'not-utf-8';

/**
 * 54차: 텍스트 바이트 → {text, encoding}. res.text()는 늘 UTF-8이라 UTF-16 txt(메모장 "유니코드" 저장)의 머리가 깨져 bad_txt였다.
 * BOM: EF BB BF(떼어 냄) · FF FE = utf-16le · FE FF = utf-16be. BOM 없으면 앞 4 KB의 짝·홀 자리 NUL로 UTF-16을 알아보고,
 * 아니면 UTF-8(fatal 아님 — 잘못된 바이트가 있으면 'not-utf-8', 글은 U+FFFD로). 화면 web/js/lib/ksatxt.js decodeTxt와 같은 규칙.
 */
export function decodeTxt(b: Uint8Array): { text: string; encoding: TxtEncoding } {
  const dec = (enc: string, skip = 0) => new TextDecoder(enc, { ignoreBOM: true }).decode(b.subarray(skip));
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

// Drive 검색어(q) 주입 방지 (S6). 백슬래시 먼저, 그 다음 홑따옴표.
export function escapeQ(name: string): string {
  return name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// 구글 오류 본문에서 짧은 이유 코드만 꺼낸다 — message 등 원문은 서버 로그에도 남기지 않는다.
function errorReason(text: string): string {
  try {
    const error = JSON.parse(text).error;
    const reason = error?.errors?.[0]?.reason ?? error?.status;
    return typeof reason === 'string' ? reason.slice(0, 64) : '-';
  } catch {
    return '-';
  }
}

const RATE_REASONS = new Set(['userRateLimitExceeded', 'rateLimitExceeded', 'RESOURCE_EXHAUSTED']);

export function makeDriveStorage(env: Env, fetchFn: FetchFn, log: Logger = console.error): Storage {
  // 모든 Drive 호출의 유일한 통로. 토큰을 붙이고, 오류를 매핑한다. 구글 원문·업로드 URL·토큰은 log에 절대 넘기지 않는다 (S7,S8).
  // 52차: 요청 한도(429·403 rateLimit)는 503 drive_busy — 부른 쪽이 쉬었다 다시 할지 고른다(txt_texts). 여기선 다시 하지 않는다.
  // 12-17 점검: 시간 상한(읽기 25초·쓰기 60초) + 읽기(GET)는 잠깐 오류(5xx·429·연결 끊김·시간 초과)면 두 번 더(0.5·1.5초 뒤).
  // Drive 5xx·연결 끊김은 503 upstream_busy(잠깐 뒤 다시) — 예전엔 버그와 같은 500 internal이라 화면이 "서버 오류"만 보였다.
  async function api(method: string, url: string, body?: BodyInit, headers?: Record<string, string>): Promise<Response> {
    const read = method === 'GET';
    for (let i = 0; ; i++) {
      const token = await getAccessToken(env, fetchFn, log);
      let res: Response;
      try {
        res = await fetchFn(url, { method, headers: { Authorization: `Bearer ${token}`, ...headers }, body,
          signal: AbortSignal.timeout(read ? 25_000 : 60_000) });
      } catch (e) {
        log('drive', method, e instanceof Error ? e.name : 'network');
        if (read && i < 2) { await new Promise((r) => setTimeout(r, i ? 1500 : 500)); continue; }
        throw new HttpError(503, 'upstream_busy', 'drive');
      }
      if (res.ok) return res;

      const text = await res.text().catch(() => '');
      if (res.status === 403 && text.includes('storageQuotaExceeded')) throw new HttpError(507, 'quota');
      const reason = errorReason(text);
      log('drive', res.status, reason);
      const busy = res.status === 429 || (res.status === 403 && RATE_REASONS.has(reason));
      if (read && i < 2 && (busy || res.status >= 500)) { await new Promise((r) => setTimeout(r, i ? 1500 : 500)); continue; }
      if (busy) throw new HttpError(503, 'drive_busy');
      if (res.status >= 500 || res.status === 408) throw new HttpError(503, 'upstream_busy', 'drive');
      throw new HttpError(500, 'internal');
    }
  }

  function toDriveFile(f: RawFile): DriveFile {
    return {
      id: f.id,
      md5: f.md5Checksum ?? '',
      size: Number(f.size ?? 0),
      declared: Number(f.appProperties?.declared ?? 0),
      replacements: Number(f.appProperties?.replacements ?? 0),
      pending: f.appProperties?.pending ?? '',
      issued: Number(f.appProperties?.issued ?? 0),
      ...(f.modifiedTime ? { modified: f.modifiedTime } : {}),
    };
  }

  const JSON_HEADERS = { 'Content-Type': 'application/json; charset=UTF-8' };

  async function findFolder(parent: string, name: string): Promise<string | null> {
    const q = `name='${escapeQ(name)}' and '${escapeQ(parent)}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`;
    const url = `${DRIVE}/files?q=${encodeURIComponent(q)}&fields=files(id)&orderBy=createdTime&pageSize=1`;
    const res = await api('GET', url);
    const data = (await res.json()) as { files: { id: string }[] };
    return data.files[0]?.id ?? null;
  }

  // 그 이름의 폴더 id들(가장 먼저 만들어진 것부터, 최대 limit). parents가 있으면 그중 하나 밑의 것만, 없으면 어디든 —
  // drive.file이라 앱이 만든(또는 앱이 연) 것만 나온다. 빈 parents는 [] (검색 안 함).
  async function findFolders(name: string, parents?: string[], limit = 10): Promise<string[]> {
    if (parents && !parents.length) return [];
    const inParents = parents ? ` and (${parents.map((p) => `'${escapeQ(p)}' in parents`).join(' or ')})` : '';
    const q = `name='${escapeQ(name)}'${inParents} and mimeType='${FOLDER_MIME}' and trashed=false`;
    const res = await api('GET', `${DRIVE}/files?q=${encodeURIComponent(q)}&fields=files(id)&orderBy=createdTime&pageSize=${limit}`);
    return ((await res.json()) as { files: { id: string }[] }).files.map((f) => f.id);
  }

  // 앱에 보이는 폴더·파일인가 — 404, 403 appNotAuthorizedToFile(drive.file이라 앱이 모르는 것: 사람이 만든 폴더 등)는 오류가
  // 아니라 false. 그 밖의 403·401·429·5xx는 그대로 오류(리뷰 N5).
  async function visible(id: string): Promise<boolean> {
    const token = await getAccessToken(env, fetchFn, log);
    const res = await fetchFn(`${DRIVE}/files/${encodeURIComponent(id)}?fields=id`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
    const text = await res.text().catch(() => '');
    if (res.ok) return true;
    const reason = errorReason(text);
    if (res.status === 404 || (res.status === 403 && reason === 'appNotAuthorizedToFile')) return false;
    log('drive', res.status, reason);
    throw new HttpError(500, 'internal');
  }

  // 14차: 이름으로 어디서든 찾은 X 중 '최상위 폴더로 볼 수 있는 것'만(가장 먼저 만든 것부터) — 부모가 ROOT·ROOT 밑 시스템이거나
  // 앱에 안 보이는 폴더(사람이 만든 시스템 — 그리로 옮긴 경우). 앱 자기 트리 안(예: 이름이 '설치'인 도시 폴더)은 버린다(리뷰 N1).
  async function topCandidates(x: string, root: string, sys: string[]): Promise<string[]> {
    const q = `name='${escapeQ(x)}' and mimeType='${FOLDER_MIME}' and trashed=false`;
    const res = await api('GET', `${DRIVE}/files?q=${encodeURIComponent(q)}&fields=files(id,parents,createdTime)&orderBy=createdTime&pageSize=10`);
    const known = new Set([root, ...sys]);
    const out: string[] = [];
    for (const f of ((await res.json()) as { files: { id: string; parents?: string[] }[] }).files) {
      const parent = f.parents?.[0];
      // 부모가 없거나 비었으면 = 앱이 부모를 못 본다(사람이 만든 폴더 밑) → 받는다(리뷰 N5)
      if (!parent || known.has(parent) || !(await visible(parent))) out.push(f.id);
    }
    return out;
  }

  async function create(metadata: Record<string, unknown>): Promise<string> {
    const res = await api('POST', `${DRIVE}/files?fields=id`, JSON.stringify(metadata), JSON_HEADERS);
    return ((await res.json()) as { id: string }).id;
  }

  async function findFile(parent: string, name: string): Promise<DriveFile | null> {
    const q = `name='${escapeQ(name)}' and '${escapeQ(parent)}' in parents and mimeType!='${FOLDER_MIME}' and trashed=false`;
    // orderBy=createdTime: 같은 이름의 파일이 여러 개면 sessions·complete가 항상 같은(가장 먼저 만들어진) 것을 본다.
    const url = `${DRIVE}/files?q=${encodeURIComponent(q)}&orderBy=createdTime&fields=files(${FILE_FIELDS})&pageSize=1`;
    const res = await api('GET', url);
    const data = (await res.json()) as { files: RawFile[] };
    const f = data.files[0];
    return f ? toDriveFile(f) : null;
  }

  // 14차: 옮겨 가는 최상위 폴더 X(SYSTEM_MOVED)의 실제 자리 — 시스템/X → 옛 X → (만들 때만) 시스템/X에 새로.
  // 읽기·쓰기 같은 규칙이라 옛 X에 데이터가 있는 동안 시스템 밑에 빈 X가 생겨 둘로 쪼개지지 않는다. 사람이 아무 때나
  // 옮기므로 이 storage(= 요청 하나) 동안만 기억한다. 같은 X를 동시에 찾아도 약속 하나를 같이 기다린다(만들기 한 번).
  // 쓰기(ensurePath)가 한 번이라도 옮겨 가는 폴더를 지나면 시스템 폴더 자체는 앱이 먼저 만들어 둔다 — drive.file 범위라 사람이
  // Drive 웹에서 만든 폴더는 앱에 안 보인다. 사람은 앱이 만든 시스템으로 끌어다 넣기만 한다(docs/drive-folders.md).
  // 읽기만 하는 요청(거절되는 업로드 등)은 아무것도 만들지 않는다.
  // 시스템이 여럿이면(동시 첫 쓰기·사람이 만든 것) X가 든 쪽을, 어느 시스템·옛 자리에도 없으면 이름으로 어디서든 한 번 더 찾는다 —
  // drive.file이라 결과는 앱이 만든 X뿐이고, 가장 먼저 만들어진 것이 원래 데이터를 가진 것(사람이 만든 시스템으로 옮긴 경우도 이걸로).
  type Sys = { root: string; sys: string[] } | null;
  let systemDir: Promise<Sys> | undefined;
  function system(make: boolean): Promise<Sys> {
    let p =
      systemDir ??
      (async () => {
        const root = await findFolder('root', ROOT);
        return root ? { root, sys: await findFolders(SYSTEM_DIR, [root]) } : null;
      })();
    if (make) p = p.then(async (s) => (!s || s.sys.length ? s : { root: s.root, sys: [await create({ name: SYSTEM_DIR, mimeType: FOLDER_MIME, parents: [s.root] })] }));
    systemDir = p;
    p.catch(() => (systemDir = undefined)); // 실패는 기억하지 않는다(다음 호출이 다시 찾는다)
    return p;
  }

  const tops = new Map<string, Promise<string | null>>();
  function top(x: string, make: boolean): Promise<string | null> {
    let p =
      tops.get(x) ??
      system(false).then(
        async (s) => s && ((await findFolders(x, s.sys, 1))[0] ?? (await findFolder(s.root, x)) ?? (await topCandidates(x, s.root, s.sys))[0] ?? null),
      );
    if (make) p = Promise.all([p, system(true)]).then(([id]) => id ?? walk([ROOT, SYSTEM_DIR, x], true));
    tops.set(x, p);
    p.catch(() => tops.delete(x));
    return p;
  }

  async function walk(names: string[], make: boolean): Promise<string | null> {
    let parent = 'root';
    let rest = names;
    if (names[0] === ROOT && SYSTEM_MOVED.includes(names[1])) {
      const id = await top(names[1], make);
      if (!id) return null;
      parent = id;
      rest = names.slice(2);
    }
    for (const name of rest) {
      const id = (await findFolder(parent, name)) ?? (make ? await create({ name, mimeType: FOLDER_MIME, parents: [parent] }) : null);
      if (!id) return null;
      parent = id;
    }
    return parent;
  }

  return {
    async ensurePath(names) {
      return (await walk(names, true))!;
    },

    // ensurePath와 같은 폴더를 찾되 만들지는 않는다 — 한 칸이라도 없으면 null.
    findPath: (names) => walk(names, false),

    findFolders: (name, parents) => findFolders(name, parents),
    topCandidates,

    findFile,

    async createPlaceholder(parent, name, declared) {
      return create({ name, parents: [parent], appProperties: { declared: String(declared), replacements: '0', issued: '1' } });
    },

    async setDeclared(fileId, declared, replacements, pending, issued) {
      await api(
        'PATCH',
        `${DRIVE}/files/${encodeURIComponent(fileId)}?fields=id`,
        JSON.stringify({
          appProperties: { declared: String(declared), replacements: String(replacements), pending, issued: String(issued) },
        }),
        JSON_HEADERS,
      );
    },

    async keepHeadRevision(fileId) {
      const id = encodeURIComponent(fileId);
      const res = await api('GET', `${DRIVE}/files/${id}?fields=headRevisionId`);
      const rev = ((await res.json()) as { headRevisionId?: string }).headRevisionId;
      if (!rev) return; // 내용이 없는 자리표시: 지킬 리비전이 없다
      await api('PATCH', `${DRIVE}/files/${id}/revisions/${encodeURIComponent(rev)}?fields=id`, JSON.stringify({ keepForever: true }), JSON_HEADERS);
    },

    async startUpload(fileId, size, origin) {
      const res = await api(
        'PATCH',
        `${UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=resumable&fields=id,md5Checksum,size`,
        JSON.stringify({}),
        { ...JSON_HEADERS, 'X-Upload-Content-Length': String(size), ...(origin ? { Origin: origin } : {}) },
      );
      const location = res.headers.get('Location');
      if (!location) {
        log('drive', 'no Location');
        throw new HttpError(500, 'internal');
      }
      return location;
    },

    async putChunk(url, start, bytes, total) {
      const token = await getAccessToken(env, fetchFn, log);
      const range = start < 0 ? `bytes */${total}` : `bytes ${start}-${start + bytes.length - 1}/${total}`;
      // redirect manual: Drive의 308(Resume Incomplete)을 그대로 받고, 혹시 Location이 와도 토큰을 실은 채 따라가지 않는다.
      // 상태 질의도 빈 본문을 실어 Content-Length: 0을 보낸다 — 없으면 Drive가 411로 거절한다.
      const res = await fetchFn(url, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Range': range },
        body: start < 0 ? new Uint8Array(0) : bytes,
        redirect: 'manual',
      });
      if (res.status === 308) {
        await res.body?.cancel();
        const m = (res.headers.get('Range') ?? '').match(/^bytes=0-(\d+)$/);
        return { next: m ? Number(m[1]) + 1 : 0 };
      }
      const text = await res.text().catch(() => '');
      if (res.status === 200 || res.status === 201) {
        try {
          const md5 = (JSON.parse(text) as { md5Checksum?: unknown }).md5Checksum;
          return { done: true, md5: typeof md5 === 'string' ? md5 : null };
        } catch {
          return { done: true, md5: null };
        }
      }
      if (res.status === 404 || res.status === 410) throw new HttpError(409, 'stale');
      if (res.status === 403 && text.includes('storageQuotaExceeded')) throw new HttpError(507, 'quota');
      log('drive', res.status, errorReason(text)); // 업로드 주소·바이트는 남기지 않는다 (S7)
      throw new HttpError(500, 'internal');
    },

    async listFiles(folderId) {
      const out: (DriveFile & { name: string })[] = [];
      let pageToken: string | undefined;
      do {
        const q = `'${escapeQ(folderId)}' in parents and trashed=false and mimeType!='${FOLDER_MIME}'`;
        const page = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const res = await api('GET', `${DRIVE}/files?q=${encodeURIComponent(q)}&orderBy=createdTime&fields=nextPageToken,files(name,${FILE_FIELDS})&pageSize=1000${page}`);
        const data = (await res.json()) as { nextPageToken?: string; files: (RawFile & { name: string })[] };
        for (const f of data.files) out.push({ ...toDriveFile(f), name: f.name });
        pageToken = data.nextPageToken;
      } while (pageToken);
      return out;
    },

    async listTree(folderId) {
      const tree = new Map<string, DriveFile>();

      async function walk(id: string, prefix: string): Promise<void> {
        // orderBy=createdTime: 동명 폴더/파일이 있을 때 "가장 먼저 만들어진 것"이 항상 먼저 온다.
        const seenFolderNames = new Set<string>();
        let pageToken: string | undefined;
        do {
          const q = `'${escapeQ(id)}' in parents and trashed=false`;
          const page = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
          const url = `${DRIVE}/files?q=${encodeURIComponent(q)}&orderBy=createdTime&fields=nextPageToken,files(name,mimeType,${FILE_FIELDS})&pageSize=1000${page}`;
          const res = await api('GET', url);
          const data = (await res.json()) as {
            nextPageToken?: string;
            files: (RawFile & { name: string; mimeType: string })[];
          };
          for (const f of data.files) {
            const relPath = prefix ? `${prefix}/${f.name}` : f.name;
            if (f.mimeType === FOLDER_MIME) {
              // 동명 폴더가 여러 개면 가장 먼저(이미 createdTime 순) 만난 것만 따라간다 — 나머지는 무시.
              if (seenFolderNames.has(f.name)) continue;
              seenFolderNames.add(f.name);
              await walk(f.id, relPath);
            } else if (!tree.has(relPath)) {
              // 동명 파일이 여러 개면 가장 먼저 만난(가장 먼저 만들어진) 것만 남긴다.
              tree.set(relPath, toDriveFile(f));
            }
          }
          pageToken = data.nextPageToken;
        } while (pageToken);
      }

      await walk(folderId, '');
      return tree;
    },

    async putSmall(parent, name, body) {
      const existing = await findFile(parent, name);
      if (existing) {
        await api('PATCH', `${UPLOAD}/files/${encodeURIComponent(existing.id)}?uploadType=media`, body, {
          'Content-Type': 'text/plain; charset=UTF-8',
        });
        return;
      }

      const boundary = `b_${crypto.randomUUID()}`;
      const metadata = JSON.stringify({ name, parents: [parent] });
      const multipart =
        `--${boundary}\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: text/plain; charset=UTF-8\r\n\r\n${body}\r\n` +
        `--${boundary}--`;
      await api('POST', `${UPLOAD}/files?uploadType=multipart`, multipart, {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      });
    },

    async copy(fileId, parent, name) {
      await api(
        'POST',
        `${DRIVE}/files/${encodeURIComponent(fileId)}/copy?fields=id`,
        JSON.stringify({ name, parents: [parent] }),
        JSON_HEADERS,
      );
    },

    async remove(fileId) {
      await api('DELETE', `${DRIVE}/files/${encodeURIComponent(fileId)}`);
    },

    async listChildren(folderId) {
      const children: { id: string; name: string }[] = [];
      let pageToken: string | undefined;
      do {
        const q = `'${escapeQ(folderId)}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`;
        const page = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const res = await api('GET', `${DRIVE}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name)&pageSize=1000${page}`);
        const data = (await res.json()) as { nextPageToken?: string; files: { id: string; name: string }[] };
        children.push(...data.files.map(({ id, name }) => ({ id, name })));
        pageToken = data.nextPageToken;
      } while (pageToken);
      return children;
    },

    async removeFolder(folderId) {
      await api('DELETE', `${DRIVE}/files/${encodeURIComponent(folderId)}`);
    },

    async rename(fileId, name) {
      await api('PATCH', `${DRIVE}/files/${encodeURIComponent(fileId)}?fields=id`, JSON.stringify({ name }), JSON_HEADERS);
    },

    async trash(fileId) {
      await api('PATCH', `${DRIVE}/files/${encodeURIComponent(fileId)}?fields=id`, JSON.stringify({ trashed: true }), JSON_HEADERS);
    },

    async untrash(fileId) {
      await api('PATCH', `${DRIVE}/files/${encodeURIComponent(fileId)}?fields=id`, JSON.stringify({ trashed: false }), JSON_HEADERS);
    },

    async move(fileId, fromParent, toParent) {
      await api('PATCH', `${DRIVE}/files/${encodeURIComponent(fileId)}?addParents=${encodeURIComponent(toParent)}&removeParents=${encodeURIComponent(fromParent)}&fields=id`, '{}', JSON_HEADERS);
    },

    async meta(fileId) {
      const token = await getAccessToken(env, fetchFn, log);
      const res = await fetchFn(`${DRIVE}/files/${encodeURIComponent(fileId)}?fields=id,name,parents,trashed,size,mimeType`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
      const text = await res.text().catch(() => '');
      if (!res.ok) {
        const reason = errorReason(text);
        if (res.status === 404 || (res.status === 403 && reason === 'appNotAuthorizedToFile')) return null; // visible()와 같게
        log('drive', res.status, reason);
        const busy = res.status === 429 || res.status >= 500;
        throw new HttpError(busy ? 503 : 500, busy ? 'upstream_busy' : 'internal');
      }
      const f = JSON.parse(text) as { id: string; name: string; parents?: string[]; trashed?: boolean; size?: string; mimeType?: string };
      return { id: f.id, name: f.name, parents: f.parents ?? [], trashed: !!f.trashed, size: Number(f.size ?? 0), folder: f.mimeType === FOLDER_MIME };
    },

    async searchByName(name, limit) {
      const q = `name contains '${escapeQ(name)}' and trashed=false`;
      const res = await api('GET', `${DRIVE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=${Math.max(1, Math.min(limit, 1000))}`);
      return ((await res.json()) as { files: { id: string; name: string }[] }).files.map(({ id, name }) => ({ id, name }));
    },

    async getText(fileId) {
      const res = await api('GET', `${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media`);
      return decodeTxt(new Uint8Array(await res.arrayBuffer())).text; // 54차: UTF-16·BOM도(res.text()는 UTF-8만)
    },

    async getBytes(fileId, range) {
      const res = await api('GET', `${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media`, undefined,
        range ? { Range: `bytes=${range[0]}-${range[1]}` } : undefined);
      return res.body;
    },

    async accessToken() {
      const token = await getAccessToken(env, fetchFn, log);
      return { token, expiresIn: tokenExpiresInSeconds() };
    },
  };
}
