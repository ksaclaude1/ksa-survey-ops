// asset_sessions 액션: 바운더리·링크 SHP 묶음을 Drive에 올릴 재개형(resumable) 업로드 주소를 낸다.
// session.ts와 같은 placeholder-first + setDeclared/startUpload 경로를 재사용한다 — 다만 여기엔 day·GPSLog 같은
// 하루 상한 로직이 없다(요청당 개수·파일당 크기만). 도시 이름(Drive 경로)과 관리자 권한은 app_city_name 한 번으로.
import { decodeTxt, foldTree, type DriveFile, type Storage, type TxtEncoding } from '../drive.ts';
import { asObject, isCalendarDay, validSegment, validateFile as validateUploadShape, type Rules } from '../validate.ts';
import { HttpError } from '../errors.ts';
import { boundaryDir, ETC_BASE_NAME, ETC_IMPORT_RE, etcBaseDir, etcDir, installerDir, mainBoundaryDir, networkDir, networkKsaDir, noticeDir } from '../paths.ts';
import type { Db } from '../db.ts';
import { MAX_ETC_CHUNK } from '../etc_merge.ts';

export type Kind = 'boundary' | 'boundary_txt' | 'boundary_main' | 'boundary_main_txt' | 'network' | 'network_ksa' | 'installer' | 'link_compact' | 'etc_base' | 'etc_import' | 'notice';
// differs(32차): createOnly로 건너뛴 파일이 내용(md5)까지 다를 때 — 화면이 "이미 있음(내용 다름)"과 Drive 확인(R21)을 가른다.
type Result = { name: string; url: string } | { name: string; skip: true; differs?: true };
// createOnly(24차 "새 바운더리만 추가"): 다 올라간 같은 이름 파일이 있으면 내용이 달라도 덮지 않고 skip.
type AssetFile = { kind: Kind; name: string; size: number; md5: string; createOnly: boolean };

const SHP_EXT = ['.shp', '.shx', '.dbf', '.prj', '.cpg'];
const KIND_EXT: Record<Kind, string[]> = {
  boundary: SHP_EXT,
  boundary_txt: ['.txt'],
  boundary_main: SHP_EXT,
  boundary_main_txt: ['.txt'],
  network: SHP_EXT,
  network_ksa: ['.dat', '.dbf'], // 이름까지 KSA_NAMES로 본다
  installer: ['.exe', '.sha256'], // 이름까지 installerName으로 본다
  link_compact: ['.ksl'], // 이름까지 COMPACT_RE로 본다
  etc_base: ['.db'], // 30차 리뷰 m11 — 이름은 ETC_BASE_NAME 하나(크기 상한은 upload_rules max_file_bytes)
  // 12-16 공지 첨부(관리자) — 사진·문서·압축·도면. 이름 = n{시각}_{원래 이름}(NOTICE_RE)
  notice: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.pdf', '.txt', '.csv', '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.hwp', '.hwpx',
    '.zip', '.7z', '.kml', '.kmz', '.geojson', '.json', '.shp', '.shx', '.dbf', '.prj', '.cpg', '.mp4', '.mov'],
  etc_import: ['.db'], // 32차 이전 ETC 들여오기 — 이름 = {YYYYMMDD}_{이름}_etc.db(ETC_IMPORT_RE), 폴더 = 그 날짜의 ETC/{날짜}_ETC
};

// 21차: 링크 경량 파일(지도 표시 전용, web/js/lib/ksl.js compactName) — 이름 = 만든 원본 SHP·DBF md5. 원본은 그대로 두고 계산은 원본만.
// 관리자 화면이 만들어 같은 네트워크_링크/{도시}/ 폴더로 올린다(kind link_compact). link_files가 원본과 맞는지 이름으로 본다.
// 45차: v2 = 링크 번호표(지도 번호 → LINK 레코드 번호, 계산이 센 링크를 지도에 칠할 때)를 담은 판. v1도 그대로 받는다(지도는 그대로 그림).
export const COMPACT_RE = /^links-v([12])-([0-9a-f]{32})-([0-9a-f]{32})\.ksl$/;
const compactVer = (name: string) => Number(COMPACT_RE.exec(name)?.[1] ?? 0);
const newestFirst = <T extends { name: string }>(a: T[]) => [...a].sort((x, y) => compactVer(y.name) - compactVer(x.name)); // 안정 정렬
// ponytail: 경량 파일 상한 — 리야드급(30만 링크) gzip 몇 MB. 이상한 큰 파일만 막는다.
export const MAX_COMPACT_BYTES = 32 * 1024 * 1024;

// KSA 도로망 묶음 — 이 네 이름만(대소문자 무시, Drive엔 이 모양 그대로). _link.dat md5 = 도시 network_md5(조사자 link_md5와 비교).
export const KSA_NAMES = ['_link.dat', '_vertex.dat', '_linkBound.dat', 'LINK.dbf'];
const KSA_BY_LOWER = new Map(KSA_NAMES.map((n) => [n.toLowerCase(), n]));

// 9차 업로더 exe(도시와 무관, installerDir 한 곳). 관리자만 올리고, 로그인한 누구나 받는다.
// 55차: 이름에 판 번호 KSA_Uploader_v{N}.exe(옛 고정 이름 KSA_Uploader.exe도) + 같은 이름 .sha256. 올린 이름 그대로 두고 내준다.
const INSTALLER_RE = /^KSA_Uploader(?:_v([1-9]\d{0,5}))?\.exe(\.sha256)?$/i;

/** 받는 이름 → Drive에 쓸 모양('ksa_uploader_V23.EXE' → 'KSA_Uploader_v23.exe'), 업로더 이름이 아니면 null. */
export function installerName(name: string): string | null {
  const m = INSTALLER_RE.exec(name);
  return m ? `KSA_Uploader${m[1] ? `_v${m[1]}` : ''}.exe${m[2] ? '.sha256' : ''}` : null;
}

/** 'KSA_Uploader_v23.exe' → '23', 옛 고정 이름·.sha256·다른 이름은 null. */
export function installerNameVersion(name: string): string | null {
  const m = INSTALLER_RE.exec(name);
  return m && !m[2] ? (m[1] ?? null) : null;
}
const isInstallerExe = (name: string): boolean => !!INSTALLER_RE.exec(name) && !name.toLowerCase().endsWith('.sha256');
// ponytail: exe 상한 — 지금 9.6 MB. 함수가 통째로 흘려보내므로 넉넉히 두되 이상한 큰 파일은 막는다.
export const MAX_INSTALLER_BYTES = 50 * 1024 * 1024;
// 12-16 공지 첨부: 화면이 붙이는 앞머리 n{시각36진}{임의}_ + 원래 이름. 12-21 한 파일 500 MB(사용자 「500mb 로 올려줘」) —
// 전체 업로드 상한(upload_rules max_file_bytes)보다 커도 공지만 받는다. 받기는 크면 조각(offset·length, control_info_get과 같은 규칙).
export const NOTICE_RE = /^n[0-9a-z]{6,24}_[^/\\:*?"<>|\x00-\x1f]{1,90}$/u;
export const MAX_NOTICE_BYTES = 500 * 1024 * 1024;

const MAX_FILES_PER_REQUEST = 600;
// 파일마다 Drive 호출 2번(자리표시·세션 시작) — 차례로 하면 600개에 수백 초라 화면 타임아웃·게이트웨이(150초)에 걸렸다
// (운영 2026-11-04). 서로 다른 파일이라 겹쳐도 안전 — 4개씩.
const FILE_CONCURRENCY = 4;

/** items를 n개씩 동시에 fn — 결과는 items 순서 그대로. 하나라도 실패하면 그 오류로(나머지는 끝까지 기다리지 않음). */
export async function mapLimit<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

function badRequest(): never {
  throw new HttpError(400, 'bad_request');
}

function dirFor(kind: Kind, city: string, name = ''): string[] {
  if (kind === 'etc_import') return etcDir(name.slice(0, 8));
  if (kind === 'boundary') return boundaryDir(city);
  if (kind === 'boundary_txt') return [...boundaryDir(city), 'txt'];
  if (kind === 'boundary_main') return mainBoundaryDir(city);
  if (kind === 'boundary_main_txt') return [...mainBoundaryDir(city), 'txt'];
  if (kind === 'network_ksa') return networkKsaDir(city);
  if (kind === 'installer') return installerDir();
  if (kind === 'notice') return noticeDir();
  if (kind === 'etc_base') return etcBaseDir();
  return networkDir(city); // network·link_compact
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot).toLowerCase();
}

function parseFile(raw: unknown, rules: Rules, today: string): AssetFile {
  const { kind, name, size, md5, create_only: createOnly } = asObject(raw);
  if (createOnly !== undefined && typeof createOnly !== 'boolean') badRequest();
  if (typeof kind !== 'string' || !Object.hasOwn(KIND_EXT, kind)) badRequest();
  if (typeof name !== 'string' || !validSegment(name)) badRequest();
  if (!KIND_EXT[kind as Kind].includes(extOf(name))) badRequest();
  const fixed = kind === 'network_ksa' ? KSA_BY_LOWER : kind === 'etc_base' ? new Map([[ETC_BASE_NAME.toLowerCase(), ETC_BASE_NAME]]) : null;
  const fixedName = kind === 'installer' ? installerName(name) : fixed?.get(name.toLowerCase());
  if ((fixed || kind === 'installer') && !fixedName) badRequest();
  // size·md5 모양은 sessions.ts와 같은 규칙(validateFile) — rel은 안 쓰이니 name을 그대로 넘긴다.
  validateUploadShape({ rel: name, size: size as number, md5: md5 as string }, kind === 'notice' ? { ...rules, max_file_bytes: MAX_NOTICE_BYTES } : rules);
  if (kind === 'installer' && (size as number) > MAX_INSTALLER_BYTES) throw new HttpError(413, 'too_large');
  if (kind === 'link_compact' && !COMPACT_RE.test(name)) badRequest();
  if (kind === 'link_compact' && (size as number) > MAX_COMPACT_BYTES) throw new HttpError(413, 'too_large');
  if (kind === 'notice' && !NOTICE_RE.test(name)) badRequest();
  if (kind === 'notice' && (size as number) > MAX_NOTICE_BYTES) throw new HttpError(413, 'too_large');
  // 32차 리뷰 m6: 미래 날짜 이름은 거절(today = 'YYYY-MM-DD', 리야드)
  if (kind === 'etc_import' && !(ETC_IMPORT_RE.test(name) && isCalendarDay(name.slice(0, 8)) && name.slice(0, 8) <= today.replaceAll('-', ''))) badRequest();
  // 32차: 들여오기는 늘 createOnly — 앱이 올린 같은 이름 파일(조사자 업로드·앞선 들여오기)은 내용이 달라도 덮지 않는다.
  return { kind: kind as Kind, name: fixedName ?? name, size: size as number, md5: md5 as string, createOnly: createOnly === true || kind === 'etc_import' };
}

async function requireAdmin(db: Db, actor: string): Promise<void> {
  const me = await db.rpc<{ is_admin?: boolean }>('app_me', { p_actor: actor });
  if (me?.is_admin !== true) throw new HttpError(403, 'forbidden');
}

function cityIdArg(x: unknown): number {
  if (typeof x !== 'number' || !Number.isInteger(x) || x < 1) badRequest();
  return x;
}

export async function assetSessions(
  storage: Storage,
  db: Db,
  rules: Rules,
  actor: string,
  body: unknown,
  origin: string | null,
  today = '9999-12-31', // 32차 리뷰 m6: etc_import 이름 날짜 상한(app.ts가 리야드 오늘을 넘긴다)
): Promise<{ results: Result[] }> {
  const { city_id: rawCityId, files: rawFiles } = asObject(body);
  if (!Array.isArray(rawFiles) || rawFiles.length === 0 || rawFiles.length > MAX_FILES_PER_REQUEST) badRequest();

  const files = rawFiles.map((f) => parseFile(f, rules, today));
  // 같은 (kind,name)이 요청 안에 두 번 — 조작 또는 화면 버그. sessions.ts의 중복 rel 검사와 같은 이유.
  const seen = new Set<string>();
  for (const f of files) {
    const key = `${f.kind}/${f.name.toLowerCase()}`;
    if (seen.has(key)) badRequest();
    seen.add(key);
  }

  // 업로더 exe(installer)·ETC 시작 기준(etc_base, 30차)은 도시와 무관 — 한 요청에 다른 종류와 섞지 않는다. 권한은 관리자(app_me).
  // 32차 etc_import(이전 ETC 들여오기)도 — 관리자만, 날짜 폴더는 파일 이름에서.
  const global = files.find((f) => f.kind === 'installer' || f.kind === 'etc_base' || f.kind === 'etc_import' || f.kind === 'notice')?.kind;
  let city = '';
  if (global) {
    if (!files.every((f) => f.kind === global)) badRequest();
    await requireAdmin(db, actor);
  } else {
    // 권한(관리자)·도시 존재를 여기서 한 번에 — 이름(Drive 경로)도 같이 받는다.
    city = (await db.rpc<{ name: string }>('app_city_name', { p_actor: actor, p_city: cityIdArg(rawCityId) })).name;
  }

  // 폴더 열쇠 = 종류(etc_import만 종류+날짜 — 날짜마다 폴더가 다르다).
  const keyOf = (f: AssetFile): string => (f.kind === 'etc_import' ? `${f.kind}/${f.name.slice(0, 8)}` : f.kind);
  const folders = new Map<string, string>();
  const trees = new Map<string, Map<string, DriveFile>>();
  for (const f of files) {
    const key = keyOf(f);
    if (folders.has(key)) continue;
    const folderId = await storage.ensurePath(dirFor(f.kind, city, f.name));
    folders.set(key, folderId);
    trees.set(key, foldTree(await storage.listTree(folderId)));
  }
  // 21차: 경량 파일은 도시에 하나.
  // - 리뷰 I2: 지금 폴더의 원본 SHP·DBF 쌍과 이름이 맞을 때만 받는다 — 늦게 끝난 옛 원본의 경량이 새 것을 지우지 않게(409, 아무것도 안 지움).
  // - 리뷰 M1·M2: 옛 .ksl은 휴지통으로(30일 되살림). 같은 이름이 여럿이면(관리자 둘이 동시에) 가장 최근 것 하나만 남긴다.
  const compact = files.find((f) => f.kind === 'link_compact');
  if (compact) {
    const tree = trees.get('link_compact')!;
    const top = [...tree].filter(([rel]) => !rel.includes('/')).map(([rel, f]) => ({ name: rel, md5: f.md5, size: f.size }));
    if (!compactFresh(compact.name, top)) throw new HttpError(409, 'stale_compact');
    const ksl = (await storage.listFiles(folders.get('link_compact')!)).filter((f) => extOf(f.name) === '.ksl');
    const keep = ksl.filter((f) => f.name.toLowerCase() === compact.name.toLowerCase()).at(-1);
    for (const f of ksl) if (f !== keep) await storage.trash(f.id);
    if (keep) tree.set(compact.name.toLowerCase(), keep);
    else tree.delete(compact.name.toLowerCase());
  }

  // 폴더 준비(위)는 차례로 — boundary·boundary_txt가 같은 상위 폴더를 만들 수 있어 겹치면 동명 폴더가 둘 생긴다.
  const results = await mapLimit(files, FILE_CONCURRENCY, async (f): Promise<Result> => {
    const tree = trees.get(keyOf(f))!;
    const existing = tree.get(f.name.toLowerCase());
    if (existing && existing.md5 === f.md5) return { name: f.name, skip: true };
    if (existing && f.createOnly && existing.md5 !== '') return { name: f.name, skip: true, differs: true }; // 덜 올라간 자리(md5 '')만 이어서

    let fileId: string;
    if (existing) {
      // 업로더 exe를 바꿀 땐 옛 내용(head 리비전)을 영구 보관 — 새 exe가 잘못되면 Drive에서 되돌릴 수 있게.
      if (f.kind === 'installer' && existing.md5 !== '') await storage.keepHeadRevision(existing.id);
      const replacements = existing.md5 !== '' ? existing.replacements + 1 : existing.replacements;
      await storage.setDeclared(existing.id, f.size, replacements, f.md5, existing.issued + 1);
      fileId = existing.id;
    } else {
      fileId = await storage.createPlaceholder(folders.get(keyOf(f))!, f.name, f.size);
    }
    return { name: f.name, url: await storage.startUpload(fileId, f.size, origin ?? undefined) };
  });

  // 55차: 설치 폴더엔 마지막으로 올린 exe 한 벌만. 이 요청의 exe(+ 같은 이름 .sha256)가 다 올라가 있으면(화면의 R21 확인 = 전부 skip)
  // 다른 이름의 업로더 exe·.sha256은 휴지통으로(30일 되살림, .ksl과 같은 규칙). 올리는 도중엔 안 지운다 — 그동안 옛 exe를 내준다.
  const newExe = global === 'installer' ? files.find((f) => isInstallerExe(f.name)) : undefined;
  if (newExe && results.every((r) => 'skip' in r)) {
    const keep = new Set([newExe.name.toLowerCase(), `${newExe.name}.sha256`.toLowerCase()]);
    for (const f of await storage.listFiles(folders.get('installer')!)) {
      if (installerName(f.name) && !keep.has(f.name.toLowerCase())) await storage.trash(f.id);
    }
  }

  return { results };
}

const MD5_RE = /^[0-9a-f]{32}$/;

/** network_ksa_finish {city_id, md5: {이름: md5}}: KSA 도로망 네 파일을 다 올린 뒤(화면의 Drive 확인 R21 다음). md5 = 화면이
 * 방금 올리고 확인한 네 파일 값(KSA_NAMES 이름 그대로). Drive에 네 개가 다 있고 각각 그 md5와 같을 때만 _link.dat의 **Drive** md5를
 * cities.network_md5에 저장. 하나라도 없으면 409 network_incomplete, 내용이 다르면(앞 시도가 남긴 옛 파일 등) 409 network_mismatch
 * — 둘 다 저장 안 함(반쯤 바뀐 묶음을 새 버전으로 믿지 않는다). */
export async function networkKsaFinish(storage: Storage, db: Db, actor: string, body: unknown): Promise<{ network_md5: string }> {
  const { city_id, md5 } = asObject(body);
  const cityId = cityIdArg(city_id);
  const want = asObject(md5);
  if (Object.keys(want).length !== KSA_NAMES.length || KSA_NAMES.some((n) => typeof want[n] !== 'string' || !MD5_RE.test(want[n] as string))) badRequest();
  const { name: city } = await db.rpc<{ name: string }>('app_city_name', { p_actor: actor, p_city: cityId });
  const folder = await storage.findPath(networkKsaDir(city));
  const tree = folder ? foldTree(await storage.listTree(folder)) : new Map<string, DriveFile>();
  const got = KSA_NAMES.map((n) => tree.get(n.toLowerCase()));
  if (got.some((f) => !f || f.md5 === '')) throw new HttpError(409, 'network_incomplete');
  if (got.some((f, i) => f!.md5 !== want[KSA_NAMES[i]])) throw new HttpError(409, 'network_mismatch');
  return db.rpc('app_city_set_network_md5', { p_actor: actor, p_city: cityId, p_md5: got[0]!.md5 });
}

/** network_ksa_status {city_id} → {network_md5|null} — [도시 설정]의 "KSA 도로망: 있음/없음"(관리자). */
export function networkKsaStatus(db: Db, actor: string, body: unknown): Promise<{ network_md5: string | null }> {
  return db.rpc('app_city_network_md5', { p_actor: actor, p_city: cityIdArg(asObject(body).city_id) });
}

// ---- link_files · asset_get (5차 B): 지도가 도시를 열 때 가져오기 때 올린 링크 SHP를 바로 읽는다 ----
// 브라우저 → Drive 직접은 CORS·토큰 문제라 함수가 바이트를 그대로 흘려보낸다(스트림 — 함수 메모리에 다 안 올린다).
// 읽기만이라 조사자도 된다(app_city_name_view = 활성 사용자). 이름은 그 도시 네트워크_링크 폴더 바로 밑 SHP 묶음 파일만.
// ponytail: 파일당 상한 — 리야드 링크 SHP가 수십 MB. 더 큰 도시가 나오면 화면이 bbox로 잘라 받는 방식으로.
export const MAX_GET_BYTES = 150 * 1024 * 1024;

// 읽기용 폴더 종류 — 이름으로 고를 수 있는 건 이 표의 것뿐(폴더는 도시 이름으로 서버가 정한다, 경로 탈출 없음).
// boundary_txt·boundary_main_txt = 현황 표의 [txt] 내려받기(가져오기 때 올린 KSA txt 그대로).
// 81차: boundary_main = 메인도로 폴더의 SHP 묶음(링크 묶음 바운더리 [내려받기] → 올린 링크 SHP 그 레코드로 SHP를 만든다).
// 88차: *_txt_auto = 계산 엔진(ci/compute.py auto_txts)이 올린 txt가 없는 폴리곤 바운더리의 링크 txt([SelectedLinkOffsets] 채움).
// 사람이 올리는 txt/와 따로 — 다시 계산 연장(51차, txt 오프셋)은 txt/만 읽는다. 화면은 올린 txt가 없을 때만 이것을 받는다.
type GetKind = 'link' | 'boundary_txt' | 'boundary_main_txt' | 'boundary_main' | 'boundary_txt_auto' | 'boundary_main_txt_auto';
const GET_KINDS: Record<GetKind, { dir: (city: string) => string[]; ext: string[] }> = {
  link: { dir: networkDir, ext: [...SHP_EXT, '.ksl'] }, // 21차: 경량 파일도(지도 표시 전용)
  boundary_txt: { dir: (c) => dirFor('boundary_txt', c), ext: ['.txt'] },
  boundary_main_txt: { dir: (c) => dirFor('boundary_main_txt', c), ext: ['.txt'] },
  boundary_main: { dir: (c) => dirFor('boundary_main', c), ext: SHP_EXT },
  boundary_txt_auto: { dir: (c) => [...boundaryDir(c), 'txt_auto'], ext: ['.txt'] },
  boundary_main_txt_auto: { dir: (c) => [...mainBoundaryDir(c), 'txt_auto'], ext: ['.txt'] },
};

async function cityName(db: Db, actor: string, cityId: number): Promise<string> {
  return (await db.rpc<{ name: string }>('app_city_name_view', { p_actor: actor, p_city: cityId })).name;
}

/** 폴더 바로 밑, 확장자가 맞고 내용이 다 올라간 파일만. 같은 이름이 여럿이면 먼저 만든 것만(asset_get findFile과 같은 것),
 * 대소문자만 다른 쌍둥이도 먼저 만든 것만(foldTree와 같은 규칙) — 이름은 원래 모양 그대로. 폴더가 없으면 빈 목록.
 * 29차: listTree(하위 폴더까지 — 네트워크_링크/{도시}/KSA 목록 한 번 더)가 아니라 바로 밑만(listFiles) — 탭을 열 때마다 부른다. */
type LinkFile = { name: string; size: number; md5: string };
async function listFolder(storage: Storage, dir: string[], exts: string[]): Promise<LinkFile[]> {
  const folder = await storage.findPath(dir);
  return folder ? pickFiles(await storage.listFiles(folder), exts) : [];
}

function pickFiles(all: (DriveFile & { name: string })[], exts: string[]): LinkFile[] {
  const exact = new Set<string>();
  const seen = new Set<string>();
  const files: LinkFile[] = [];
  for (const f of all) {
    if (exact.has(f.name)) continue; // 같은 이름 — listTree처럼 먼저 만든 것만
    exact.add(f.name);
    const key = f.name.toLowerCase();
    if (f.md5 === '' || !exts.includes(extOf(f.name)) || seen.has(key)) continue;
    seen.add(key);
    files.push({ name: f.name, size: f.size, md5: f.md5 });
  }
  return files;
}

/** 경량 파일 이름이 files(폴더 바로 밑) 안의 SHP·같은 이름 DBF 한 쌍의 md5로 만든 것인가 — 지금 원본과 맞는가. */
function compactFresh(name: string, files: { name: string; md5: string }[]): boolean {
  const m = COMPACT_RE.exec(name);
  if (!m) return false;
  const md5Of = new Map(files.map((f) => [f.name.toLowerCase(), f.md5]));
  return files.some((s) => extOf(s.name) === '.shp' && s.md5 === m[2] && md5Of.get(`${s.name.toLowerCase().slice(0, -4)}.dbf`) === m[3]);
}

/** {city_id} → 그 도시 링크 폴더 바로 밑의 SHP 묶음 파일들 + compact(21차: 지금 있는 SHP·DBF 한 쌍(같은 이름)의 md5로 만든
 * 경량 파일, 없거나 낡았으면 null). md5 = 화면이 받은 바이트를 브라우저에 보관하는 열쇠. 화면은 자기가 고른 쌍과 이름이 같은지 한 번 더 본다. */
export async function linkFiles(storage: Storage, db: Db, actor: string, body: unknown): Promise<{ files: LinkFile[]; compact: LinkFile | null }> {
  const city = await cityName(db, actor, cityIdArg(asObject(body).city_id));
  const all = await listFolder(storage, networkDir(city), [...SHP_EXT, '.ksl']);
  const files = all.filter((f) => extOf(f.name) !== '.ksl');
  return { files, compact: newestFirst(all).find((f) => extOf(f.name) === '.ksl' && compactFresh(f.name, files)) ?? null }; // 45차: v2 먼저
}

/** 29차 link_compact_status {city_id} → [도시 설정]의 "링크 경량 파일: 있음 / 낡음 / 없음"(관리자만 — app_city_name).
 * fresh = 지금 원본 SHP·DBF 쌍과 맞는 것(link_files의 compact와 같은 판단), stale = .ksl은 있는데 원본과 안 맞음(가장 최근 것),
 * none = 원본은 있는데 .ksl 없음, no_links = 원본 SHP·DBF 쌍이 없음. 올리는 중인 자리표시(md5 '')는 없는 것으로 본다. */
// 45차: old = 원본과 맞지만 v1(링크 번호표 없음) — [지금 만들기]로 v2를 만든다.
type CompactStatus = { state: 'fresh' | 'old' | 'stale' | 'none' | 'no_links'; name?: string; size?: number; modified?: string | null };
export async function linkCompactStatus(storage: Storage, db: Db, actor: string, body: unknown): Promise<CompactStatus> {
  const { name: city } = await db.rpc<{ name: string }>('app_city_name', { p_actor: actor, p_city: cityIdArg(asObject(body).city_id) });
  const folder = await storage.findPath(networkDir(city));
  const all = folder ? await storage.listFiles(folder) : [];
  const files = pickFiles(all, SHP_EXT);
  const pair = files.some((s) => extOf(s.name) === '.shp' && files.some((d) => d.name.toLowerCase() === `${s.name.toLowerCase().slice(0, -4)}.dbf`));
  // 리뷰 M8: link_files와 같은 고르기(같은 이름은 먼저 만든 것 — 그게 덜 올라간 자리표시면 없음)
  const ksl = pickFiles(all, ['.ksl']);
  const pick = newestFirst(ksl).find((f) => compactFresh(f.name, files)) ?? ksl.at(-1);
  if (!pick) return { state: pair ? 'none' : 'no_links' };
  const modified = all.find((f) => f.name === pick.name && f.md5 === pick.md5)?.modified ?? null;
  const state = !compactFresh(pick.name, files) ? 'stale' : compactVer(pick.name) < 2 ? 'old' : 'fresh';
  return { state, name: pick.name, size: pick.size, modified };
}

/** 33차 import_files {city_id} → 가져오기 대화상자의 항목마다 "지금 Drive에 있음 (이름, 날짜)"(관리자만 — app_city_name).
 * 종류마다 {count, name(SHP 묶음이면 .shp 하나 — 링크는 지도처럼 이름에 link 든 것, 나머지는 가장 늦게 올린 것),
 * modified(SHP면 그 .shp 날짜, txt·KSA면 가장 늦은 것)} 또는 없으면 null.
 * 읽기만 — 옛 Edge는 이 action을 몰라 400, 화면은 상태 없이 그대로 쓴다(배포 순서 무관). */
type Have = { count: number; shp: number; name: string | null; modified: string | null } | null; // 44차 shp = .shp 개수(묶음 수)
const IMPORT_KINDS: [Kind, string[]][] = [
  ['boundary', SHP_EXT], ['boundary_txt', ['.txt']], ['network', SHP_EXT],
  ['boundary_main', SHP_EXT], ['boundary_main_txt', ['.txt']], ['network_ksa', ['.dat', '.dbf']],
];
export async function importFiles(storage: Storage, db: Db, actor: string, body: unknown): Promise<Record<string, Have>> {
  const { name: city } = await db.rpc<{ name: string }>('app_city_name', { p_actor: actor, p_city: cityIdArg(asObject(body).city_id) });
  const out = await Promise.all(IMPORT_KINDS.map(async ([kind, exts]): Promise<[string, Have]> => {
    const folder = await storage.findPath(dirFor(kind, city));
    const all = folder ? await storage.listFiles(folder) : [];
    let files = pickFiles(all, exts);
    if (kind === 'network_ksa') files = files.filter((f) => KSA_BY_LOWER.has(f.name.toLowerCase()));
    if (!files.length) return [kind, null];
    const modOf = (f: LinkFile) => all.find((a) => a.name === f.name && a.md5 === f.md5)?.modified ?? '';
    const shps = files.filter((f) => extOf(f.name) === '.shp');
    // 리뷰 M4: SHP 묶음은 대표 .shp 하나의 이름과 그 파일 날짜 — 링크는 지도와 같은 것(이름에 link), 나머지는 가장 늦게 올린 .shp.
    const latest = [...shps].sort((a, b) => modOf(a).localeCompare(modOf(b))).at(-1);
    const rep = kind === 'network' ? shps.find((f) => /link/i.test(f.name)) ?? shps[0] : latest;
    const modified = (rep ? modOf(rep) : files.map(modOf).sort().at(-1)) || null;
    return [kind, { count: files.length, shp: shps.length, name: rep?.name ?? null, modified }];
  }));
  return Object.fromEntries(out);
}

/** 44차 [덮어쓰기]의 Drive 쪽. 옛 파일 = 그 종류 폴더 바로 밑, 그 확장자 파일 중 keep(이번에 올린 새 파일 이름, 대소문자 무시 —
 * 업로드도 대소문자 무시로 같은 파일을 그 자리에서 바꾼다: foldTree) 밖의 것. alley = 바운더리 폴더 SHP 묶음 + txt 폴더 .txt,
 * main = 메인도로 폴더 + 그 txt, link = 링크 폴더 SHP 묶음 + 경량 .ksl(남는 새 원본 쌍과 맞는 것은 옛 것 아님). 하위 폴더(메인도로/·KSA/)는 안 봄.
 * keep의 .shp가 그 폴더에 다 올라가 있어야 한다 — 아니면 409 new_missing(새 것 없이 옛 것만 치우지 않게).
 * 이 목록은 확정 때 재서 DB(boundary_overwrites.old_files)에 남기고, 휴지통은 그 목록의 id만 옮긴다(리뷰 I1). */
const MAX_KEEP = 2000;
export type OwKind = 'alley' | 'main' | 'link';
type OldFile = { id: string; name: string };

export function keepArg(x: unknown): string[] {
  if (!Array.isArray(x) || x.length < 1 || x.length > MAX_KEEP || !x.every((n) => typeof n === 'string' && validSegment(n))) badRequest();
  return x as string[];
}

export async function overwriteOldFiles(storage: Storage, city: string, kind: OwKind, keep: string[]): Promise<OldFile[]> {
  const keepSet = new Set(keep.map((n) => n.toLowerCase()));
  const bundleDir = kind === 'alley' ? dirFor('boundary', city) : kind === 'main' ? dirFor('boundary_main', city) : networkDir(city);
  const dirs: [string[], string[]][] = [[bundleDir, kind === 'link' ? [...SHP_EXT, '.ksl'] : SHP_EXT]];
  if (kind !== 'link') dirs.push([[...bundleDir, 'txt'], ['.txt']]);
  const lists = await Promise.all(dirs.map(async ([dir, exts]) => {
    const folder = await storage.findPath(dir);
    return { all: folder ? await storage.listFiles(folder) : [], exts };
  }));
  const top = lists[0].all;
  const newShp = top.filter((f) => extOf(f.name) === '.shp' && keepSet.has(f.name.toLowerCase()));
  if (!newShp.length || newShp.some((f) => f.md5 === '')) throw new HttpError(409, 'new_missing');
  const kept = top.filter((f) => keepSet.has(f.name.toLowerCase()) && f.md5 !== '');
  return lists.flatMap(({ all, exts }) => all.filter((f) => {
    if (!exts.includes(extOf(f.name)) || keepSet.has(f.name.toLowerCase())) return false;
    return !(extOf(f.name) === '.ksl' && compactFresh(f.name, kept)); // 새 원본 쌍의 경량 파일(이미 만들어졌으면)은 남긴다
  })).map((f) => ({ id: f.id, name: f.name }));
}

/** link_overwrite {city_id, token, keep} → {old, replay}: 링크 [덮어쓰기] 확정 — 새 링크 SHP가 다 올라간 뒤(화면) 옛 파일 목록을 재 남긴다. */
export async function linkOverwrite(storage: Storage, db: Db, actor: string, body: unknown, token: string): Promise<unknown> {
  const { city_id, keep } = asObject(body);
  const cityId = cityIdArg(city_id);
  const { name: city } = await db.rpc<{ name: string }>('app_city_name', { p_actor: actor, p_city: cityId });
  const old = await overwriteOldFiles(storage, city, 'link', keepArg(keep));
  const out = await db.rpc<Record<string, unknown>>('app_link_overwrite', { p_actor: actor, p_city: cityId, p_token: token, p_files: old });
  // 63차 리뷰: 링크망이 바뀌면(확정 = cities.link_rev 오름) 그 전 판으로 만든 메인 링크 묶음은 계산에서 빠진다 — 화면이 알리게 수를 같이
  const { link_stale } = await db.rpc<{ link_stale: number }>('app_link_stale', { p_actor: actor, p_city: cityId });
  return { ...out, link_stale };
}

/** import_trash_old {city_id, kind, token} → {trashed, failed}: 그 token의 확정에 남긴 옛 파일 id만 Drive 휴지통으로(files.update trashed
 * — 30일 안에 되살림, 영구 삭제 아님). 그 token이 그 도시·종류의 최신 확정이 아니면 409 superseded, 아무것도 안 옮김(SQL이 본다).
 * 옮긴 id는 목록에서 빠져 [휴지통 다시 시도]는 남은 것만. 파일마다 실패는 failed로 센다(DB는 이미 맞다). 관리자만. */
export async function importTrashOld(storage: Storage, db: Db, actor: string, body: unknown, token: string): Promise<{ trashed: number; failed: number }> {
  const { city_id, kind } = asObject(body);
  if (kind !== 'alley' && kind !== 'main' && kind !== 'link') badRequest();
  const args = { p_actor: actor, p_city: cityIdArg(city_id), p_kind: kind, p_token: token };
  const old = await db.rpc<OldFile[]>('app_overwrite_trash', { ...args, p_done: [] });
  const done: string[] = [];
  let failed = 0;
  for (const f of old ?? []) {
    try {
      await storage.trash(f.id);
      done.push(f.id);
    } catch {
      failed++;
    }
  }
  if (done.length) await db.rpc('app_overwrite_trash', { ...args, p_done: done });
  return { trashed: done.length, failed };
}

/** {city_id} → 골목길·메인도로 txt 폴더의 파일 이름들(현황 표가 바운더리별 [txt] 버튼을 켤지 정한다). */
// 88차: alley_auto·main_auto = 엔진이 만든 링크 txt 이름(txt_auto/) — 옛 화면은 모르는 키라 무시한다.
type TxtLists = { alley: string[]; main: string[]; alley_auto: string[]; main_auto: string[] };
export async function txtFiles(storage: Storage, db: Db, actor: string, body: unknown): Promise<TxtLists> {
  const city = await cityName(db, actor, cityIdArg(asObject(body).city_id));
  const kinds = ['boundary_txt', 'boundary_main_txt', 'boundary_txt_auto', 'boundary_main_txt_auto'] as const;
  const [alley, main, alleyAuto, mainAuto] = await Promise.all(kinds.map(async (k) => (await listFolder(storage, GET_KINDS[k].dir(city), ['.txt'])).map((f) => f.name)));
  return { alley, main, alley_auto: alleyAuto, main_auto: mainAuto };
}

/** 81차 main_files {city_id} → {files}: 메인도로 폴더 바로 밑 SHP 묶음 파일(이름·크기·md5 — 화면이 md5로 세션 보관). 읽기만, 조사자도. */
export async function mainFiles(storage: Storage, db: Db, actor: string, body: unknown): Promise<{ files: LinkFile[] }> {
  const city = await cityName(db, actor, cityIdArg(asObject(body).city_id));
  return { files: await listFolder(storage, GET_KINDS.boundary_main.dir(city), SHP_EXT) };
}

// 52차 txt_texts {city_id, kind, names} → {texts: {이름: 글}, failed: {이름: 이유}}: [골목길 연장 다시 계산]이 txt를 한 장씩
// asset_get으로 받다가 일부가 조용히 빠졌다(운영 2026-11-09 "클라우드에는 올라가 있어"). 이제 txt_files와 **같은 목록**(listFiles + pickFiles)에서
// 이름 → 파일 id를 잡아 그 id로 읽는다 — 이름을 다시 찾지 않으니(findFile·validSegment) 목록에 보인 것은 읽을 수 있다.
// 이름은 목록에 있는지만 본다(목록 = .txt 대소문자 무시, 앱이 만든 것). 이유: not_found(목록에 없음) · not_ready(같은 이름은 있는데 내용 없음 —
// 올리는 중이거나 Google 문서 형식) · too_large(1 MB 넘음) · budget(응답 상한 — 화면이 다음 묶음에 다시 넣는다) · rate_limited · drive_error.
export const MAX_TXT_NAMES = 100;
export const MAX_TXT_BYTES = 1024 * 1024;
export const MAX_TXT_TOTAL = 4 * 1024 * 1024; // ponytail: 응답 하나의 글 합 — 넘는 이름은 budget(화면이 다시 보낸다)
const TXT_CONCURRENCY = 5;
// 파일 하나 읽기가 Drive 한도(drive_busy)·일시 오류(internal)면 쉬었다 다시 — 이 간격만큼(테스트는 0으로 바꾼다).
export const txtRetry = { delays: [500, 1500, 4000] };
type TxtFail = 'not_found' | 'not_ready' | 'too_large' | 'budget' | 'rate_limited' | 'drive_error';

// 54차 meta {이름: {encoding, bytes}}: 받은 txt마다 알아본 인코딩·바이트 수 — 형식이 틀리면 화면이 실패 이유에 붙여 보인다(Drive 판이 뭔지 보이게).
type TxtMeta = { encoding: TxtEncoding; bytes: number };
export async function txtTexts(
  storage: Storage, db: Db, actor: string, body: unknown,
): Promise<{ texts: Record<string, string>; failed: Record<string, TxtFail>; meta: Record<string, TxtMeta> }> {
  const { city_id, kind, names } = asObject(body);
  const cityId = cityIdArg(city_id);
  if (kind !== 'boundary_txt' && kind !== 'boundary_main_txt' && kind !== 'boundary_txt_auto' && kind !== 'boundary_main_txt_auto') badRequest(); // 88차 auto(일괄 받기)
  if (!Array.isArray(names) || names.length < 1 || names.length > MAX_TXT_NAMES || !names.every((n) => typeof n === 'string' && n.length > 0 && n.length <= 512)) badRequest();
  const folder = await storage.findPath(GET_KINDS[kind].dir(await cityName(db, actor, cityId)));
  const all = folder ? await storage.listFiles(folder) : [];
  const listed = new Map(pickFiles(all, ['.txt']).map((f) => [f.name, f]));
  const texts: Record<string, string> = {};
  const failed: Record<string, TxtFail> = {};
  const meta: Record<string, TxtMeta> = {};
  const todo: { name: string; id: string }[] = [];
  let total = 0;
  for (const name of new Set(names as string[])) {
    const f = listed.get(name);
    if (!f) failed[name] = all.some((a) => a.name === name) ? 'not_ready' : 'not_found';
    else if (f.size > MAX_TXT_BYTES) failed[name] = 'too_large';
    else if (todo.length && total + f.size > MAX_TXT_TOTAL) failed[name] = 'budget';
    else {
      total += f.size;
      // pickFiles가 고른 것 = 그 이름의 첫 파일(먼저 만든 것)
      todo.push({ name, id: all.find((a) => a.name === name)!.id });
    }
  }
  await mapLimit(todo, TXT_CONCURRENCY, async ({ name, id }) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const stream = await storage.getBytes(id);
        if (!stream) throw new HttpError(500, 'internal');
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        if (bytes.length > MAX_TXT_BYTES) failed[name] = 'too_large';
        else {
          const d = decodeTxt(bytes);
          texts[name] = d.text;
          meta[name] = { encoding: d.encoding, bytes: bytes.length };
        }
        return;
      } catch (e) {
        if (attempt < txtRetry.delays.length) {
          await new Promise((r) => setTimeout(r, txtRetry.delays[attempt]));
          continue;
        }
        failed[name] = e instanceof HttpError && e.code === 'drive_busy' ? 'rate_limited' : 'drive_error';
        return;
      }
    }
  });
  return { texts, failed, meta };
}

/** {city_id, kind, name} → 파일 바이트(스트림). kind = GET_KINDS. 이름이 이상하면 400, 없으면 404, 상한 넘으면 413. */
export async function assetGet(storage: Storage, db: Db, actor: string, body: unknown): Promise<Response> {
  const { city_id, kind, name } = asObject(body);
  const cityId = cityIdArg(city_id);
  if (typeof kind !== 'string' || !Object.hasOwn(GET_KINDS, kind)) badRequest();
  const spec = GET_KINDS[kind as GetKind];
  if (typeof name !== 'string' || !validSegment(name) || !spec.ext.includes(extOf(name))) badRequest();
  const folder = await storage.findPath(spec.dir(await cityName(db, actor, cityId)));
  const file = folder ? await storage.findFile(folder, name) : null;
  if (!file || file.md5 === '') throw new HttpError(404, 'not_found');
  if (file.size > MAX_GET_BYTES) throw new HttpError(413, 'too_large');
  const stream = await storage.getBytes(file.id);
  if (!stream) throw new HttpError(500, 'internal'); // 빈 200을 내면 화면이 '깨진 SHP'로 오해한다
  // Content-Length: 중간에 끊긴 응답을 브라우저가 확실히 오류로 본다(화면도 받은 길이를 다시 잰다).
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': String(file.size) },
  });
}

// ---- installer_info · installer_get (9차): 조사자 PC에 업로더가 없을 때 홈페이지가 내려받게 ----
// 로그인한 사용자 누구나(handler가 토큰을 이미 확인 — 명단 = 활성 사용자). 폴더·이름은 서버가 정한다.
const SHA256_RE = /^\s*([0-9a-fA-F]{64})\b/;
// 43차: 업로더 버전(build_exe.ps1이 .sha256 셋째 줄에 'version=NN') — 설치된 업로더가 이 값이 자기보다 크면 스스로 바꾼다.
const VERSION_RE = /^version=(\d{1,6})\s*$/m;

type NamedFile = DriveFile & { name: string };

/** 설치 폴더의 지금 exe와 그 .sha256(다 올라간 것만, md5 ''는 올리는 중). 55차: exe가 둘 이상이면(새 것을 올렸고 옛 것을 아직
 * 휴지통에 안 넣음) 가장 최근에 다 올라간 것, 같으면 높은 판. */
async function currentInstaller(storage: Storage): Promise<{ exe: NamedFile; shaFile: NamedFile | undefined } | null> {
  const folder = await storage.findPath(installerDir());
  const files = folder ? (await storage.listFiles(folder)).filter((f) => f.md5 !== '') : [];
  const ver = (f: NamedFile) => Number(installerNameVersion(f.name) ?? 0);
  const exe = files
    .filter((f) => isInstallerExe(f.name))
    .sort((a, b) => (b.modified ?? '').localeCompare(a.modified ?? '') || ver(b) - ver(a))[0];
  if (!exe) return null;
  return { exe, shaFile: files.find((f) => f.name.toLowerCase() === `${exe.name}.sha256`.toLowerCase()) };
}

/** {} → {name,size,modified,sha256?,version?} 또는 null(아직 안 올림). name = 올린 exe 이름(55차 KSA_Uploader_vNN.exe 또는 옛 이름).
 * sha256 = 같은 이름 .sha256 첫 줄(build_exe.ps1이 쓴 것), version = 그 파일의 'version=NN' 줄(43차, sha256과 같이만 — 옛 .sha256이면 없음).
 * 55차: 이름의 판과 version= 줄이 다르면 version을 안 낸다(설치된 업로더가 어느 쪽인지 모를 exe로 바꾸지 않게 — 화면은 올릴 때 막는다). */
export async function installerInfo(
  storage: Storage,
): Promise<{ name: string; size: number; modified: string | null; sha256?: string; version?: string } | null> {
  const cur = await currentInstaller(storage);
  if (!cur) return null;
  const { exe, shaFile } = cur;
  // 화면은 exe → .sha256 차례로 올린다. .sha256이 exe보다 오래됐으면(올리는 중이거나 .sha256만 실패) 옛 값 — 안 낸다
  // (관리자 줄에 옛 8자리가 보이거나, 조사자 내려받기 확인이 맞는 exe를 거부하지 않게).
  const stale = !!(shaFile?.modified && exe.modified && shaFile.modified < exe.modified);
  const text = shaFile && !stale && shaFile.size <= 4096 ? await storage.getText(shaFile.id) : '';
  const m = SHA256_RE.exec(text);
  const named = installerNameVersion(exe.name);
  const v = m ? VERSION_RE.exec(text)?.[1] : undefined;
  const version = v !== undefined && (named === null || v === named) ? v : undefined;
  return {
    name: exe.name, size: exe.size, modified: exe.modified ?? null,
    ...(m ? { sha256: m[1].toLowerCase() } : {}), ...(version ? { version } : {}),
  };
}

/** {} → exe 바이트(스트림, attachment — 이름은 올린 그대로, 55차). installer_info와 같은 exe. 없으면 404, 상한 넘으면 413. */
export async function installerGet(storage: Storage): Promise<Response> {
  const exe = (await currentInstaller(storage))?.exe;
  if (!exe) throw new HttpError(404, 'not_found');
  if (exe.size > MAX_INSTALLER_BYTES) throw new HttpError(413, 'too_large');
  const stream = await storage.getBytes(exe.id);
  if (!stream) throw new HttpError(500, 'internal');
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${exe.name}"`, // INSTALLER_RE 모양만(따옴표·경로 없음)
      'Cache-Control': 'no-store',
      'Content-Length': String(exe.size),
    },
  });
}

const NOTICE_TYPE: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.mp4': 'video/mp4',
};

/** 12-16 공지 첨부 받기 {name} → 바이트(스트림). 로그인한 누구나(app_me). 사진은 화면이 바로 보이게 inline, 나머지는 attachment. */
export async function noticeFileGet(storage: Storage, db: Db, actor: string, body: unknown): Promise<Response> {
  const { name, offset, length, size } = asObject(body);
  if (typeof name !== 'string' || !NOTICE_RE.test(name) || !validSegment(name)) badRequest();
  const ranged = offset !== undefined || length !== undefined;
  if (ranged && !(Number.isInteger(offset) && (offset as number) >= 0 && Number.isInteger(length)
    && (length as number) >= 1 && (length as number) <= MAX_ETC_CHUNK && Number.isInteger(size))) badRequest();
  await db.rpc('app_me', { p_actor: actor });
  const folder = await storage.findPath(noticeDir());
  const file = folder ? (await storage.listFiles(folder)).find((f) => f.name === name && f.md5 !== '') : undefined;
  if (!file) throw new HttpError(404, 'not_found');
  if (file.size > MAX_NOTICE_BYTES) throw new HttpError(413, 'too_large');
  let range: [number, number] | undefined;
  if (ranged) {
    if (size !== file.size) throw new HttpError(409, 'changed');
    if ((offset as number) >= file.size) badRequest();
    range = [offset as number, Math.min(file.size, (offset as number) + (length as number)) - 1];
  }
  const stream = await storage.getBytes(file.id, range);
  if (!stream) throw new HttpError(500, 'internal');
  const type = NOTICE_TYPE[extOf(name)] ?? 'application/octet-stream';
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': type,
      'Content-Disposition': `${type.startsWith('image/') ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'private, max-age=3600',
      'Content-Length': String(range ? range[1] - range[0] + 1 : file.size),
    },
  });
}

// ---- asset_chunk (Task 26): 브라우저 → 함수 → Drive 조각 중계 ----
// 운영에서 브라우저의 Drive 직접 PUT이 CORS로 막혀서 함수가 대신 PUT한다. 본문은 JSON이 아니라 조각 바이트 그대로,
// 값은 헤더로(handler.ts가 JSON 파싱 전에 이 경로로 보낸다). 주소는 asset_sessions가 낸 Google 업로드 주소만(SSRF).
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024; // 16 × 256 KiB — 화면 조각 크기와 같다
const CHUNK_UNIT = 262_144; // Drive: 마지막이 아닌 조각은 256 KiB 배수여야 한다
const UPLOAD_PREFIX = 'https://www.googleapis.com/upload/drive/v3/files';
const INT_RE = /^(0|[1-9]\d{0,15})$/;

function uploadUrlArg(x: string | null): string {
  if (!x || !x.startsWith(UPLOAD_PREFIX)) badRequest();
  let u: URL;
  try {
    u = new URL(x);
  } catch {
    badRequest();
  }
  if (u.origin !== 'https://www.googleapis.com' || !u.pathname.startsWith('/upload/drive/v3/files') || !u.searchParams.get('upload_id')) {
    badRequest();
  }
  return x;
}

/** 헤더 검사(바이트를 읽기 전) — 주소·오프셋·전체 크기. start -1 = 상태 질의. */
export function chunkHeaders(h: Headers, rules: Rules): { url: string; start: number; total: number } {
  const url = uploadUrlArg(h.get('X-Upload-Url'));
  const startText = h.get('X-Chunk-Start') ?? '';
  const totalText = h.get('X-Total-Size') ?? '';
  if (startText !== '-1' && !INT_RE.test(startText)) badRequest();
  if (!INT_RE.test(totalText)) badRequest();
  const start = Number(startText);
  const total = Number(totalText);
  // 조각만 봐서는 종류를 모른다 — 공지 상한까지 받는다(실제 크기는 세션을 낼 때 종류별로 이미 막았다)
  if (total < 1 || total > Math.max(rules.max_file_bytes, MAX_NOTICE_BYTES) || start >= total) badRequest();
  return { url, start, total };
}

export async function assetChunk(
  storage: Storage,
  db: Db,
  actor: string,
  h: { url: string; start: number; total: number },
  bytes: Uint8Array<ArrayBuffer>,
): Promise<{ next: number } | { done: true; md5: string | null }> {
  // 관리자만 — asset_sessions(app_city_name)와 같은 권한. 조각마다 한 번(가볍다).
  const me = await db.rpc<{ is_admin?: boolean }>('app_me', { p_actor: actor });
  if (me?.is_admin !== true) throw new HttpError(403, 'forbidden');

  if (h.start < 0) {
    if (bytes.length !== 0) badRequest();
  } else {
    const end = h.start + bytes.length;
    if (bytes.length === 0 || end > h.total) badRequest();
    if (end < h.total && bytes.length % CHUNK_UNIT !== 0) badRequest();
  }
  return storage.putChunk(h.url, h.start, bytes, h.total);
}
