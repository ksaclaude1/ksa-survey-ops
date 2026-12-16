// download_list 액션(관리자 PC가 그날 조사DB+ETC를 통째로 받아갈 목록): 권한(관리자만),
// Drive 경로 → 관리자 PC 레이아웃(##조사데이터/…, ETC/…, 계산용 제외), 자리표시 제외, 빈 날짜,
// Windows에 안전하지 않은 이름 건너뛰기, 토큰이 로그에 남지 않는지.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makeDriveStorage } from '../drive.ts';
import { dbDayRoot, dbDir, etcDir, rstDir, videoDbDir } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-03T00:00:00Z');
const DAY = '20261103';
const MD5_A = 'a'.repeat(32);
const MD5_B = 'b'.repeat(32);

type Body = {
  files: { id: string; path: string; size: number; md5: string }[];
  placeholders: number;
  skipped_names: string[];
  access_token: string;
  expires_in: number;
};

async function fullSetup(
  t: TestContext,
): Promise<{ handler: (req: Request) => Promise<Response>; env: Env; adminToken: string; surveyorToken: string; drive: FakeDrive }> {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const adminToken = await tokenFor(e, '배준호', eAdmin);
  const surveyorToken = await tokenFor(e, '조사자', eSurveyor);
  await handler(request({ action: 'me' }, { Authorization: `Bearer ${adminToken}` })); // users 표 채우기
  return { handler, env: e, adminToken, surveyorToken, drive };
}

function request(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://x.test/', { method: 'POST', headers, body: JSON.stringify(body) });
}

function call(handler: (req: Request) => Promise<Response>, token: string, body: unknown): Promise<Response> {
  return handler(request(body, { Authorization: `Bearer ${token}` }));
}

// dirNames 밑 rel(여러 칸 가능)에 파일을 심는다 — 중간 폴더는 ensurePath로, 파일은 FakeDrive에 직접.
let seedCounter = 0;
async function seedUnder(
  drive: FakeDrive,
  e: Env,
  dirNames: string[],
  rel: string,
  opts: { md5?: string; size?: number } = {},
): Promise<void> {
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const segments = rel.split('/');
  const fileName = segments.pop()!;
  const folder = await storage.ensurePath([...dirNames, ...segments]);
  drive.seedFile(`seed-${++seedCounter}`, fileName, folder, opts);
}

test('surveyor_forbidden: 조사자는 download_list를 쓸 수 없다 (403)', async (t) => {
  const { handler, surveyorToken } = await fullSetup(t);

  const res = await call(handler, surveyorToken, { action: 'download_list', day: DAY });

  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: 'forbidden' });
});

test('177차 video: true면 영상조사DB가 ##영상조사데이터로 붙고, 없으면 안 붙는다', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  await seedUnder(drive, e, dbDir(DAY, '김민수'), 'DB/a.db', { md5: MD5_A, size: 10 });
  await seedUnder(drive, e, videoDbDir(DAY, '김민수'), 'DB/v.db', { md5: MD5_B, size: 11 });
  const paths = async (body: object) => ((await (await call(handler, adminToken, { action: 'download_list', day: DAY, ...body })).json()) as Body).files.map((f) => f.path);
  assert.deepEqual(await paths({}), [`##조사데이터/${DAY}_김민수(조사DB)/DB/a.db`]);
  assert.deepEqual(await paths({ video: true }), [`##영상조사데이터/${DAY}_김민수(조사DB)/DB/v.db`, `##조사데이터/${DAY}_김민수(조사DB)/DB/a.db`]);
});

test('maps_paths_to_pc_layout: 조사DB·ETC는 관리자 PC 경로로 바뀌고 계산용 rst는 들어가지 않는다', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  await seedUnder(drive, e, dbDir(DAY, '김민수'), 'DB/a.db', { md5: MD5_A, size: 10 });
  await seedUnder(drive, e, dbDir(DAY, '이수진'), 'GPSLog/b.gpx', { md5: MD5_B, size: 20 });
  await seedUnder(drive, e, etcDir(DAY), `${DAY}_김민수_etc.db`, { md5: MD5_A, size: 5 });
  await seedUnder(drive, e, etcDir(DAY), `${DAY}_이수진_etc.db`, { md5: MD5_B, size: 6 });
  await seedUnder(drive, e, rstDir(DAY, '김민수'), 'link.dat', { md5: MD5_A, size: 7 });
  // 조사DB 폴더 최상위에 브로커 자신이 쓰는 _manifest.json·link_md5.txt도 있다 — PC 레이아웃에 그대로 포함되어야 한다.
  await seedUnder(drive, e, dbDir(DAY, '김민수'), '_manifest.json', { md5: MD5_A, size: 3 });
  await seedUnder(drive, e, dbDir(DAY, '김민수'), 'link_md5.txt', { md5: MD5_B, size: 4 });

  const res = await call(handler, adminToken, { action: 'download_list', day: DAY });

  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;
  assert.equal(body.files.length, 6);
  assert.deepEqual(body.skipped_names, []);
  assert.equal(body.placeholders, 0);

  const byPath = new Map(body.files.map((f) => [f.path, f]));
  assert.equal(byPath.get(`##조사데이터/${DAY}_김민수(조사DB)/DB/a.db`)?.md5, MD5_A);
  assert.equal(byPath.get(`##조사데이터/${DAY}_김민수(조사DB)/DB/a.db`)?.size, 10);
  assert.equal(byPath.get(`##조사데이터/${DAY}_이수진(조사DB)/GPSLog/b.gpx`)?.md5, MD5_B);
  assert.equal(byPath.get(`ETC/${DAY}_ETC/${DAY}_김민수_etc.db`)?.md5, MD5_A);
  assert.equal(byPath.get(`ETC/${DAY}_ETC/${DAY}_이수진_etc.db`)?.md5, MD5_B);
  assert.ok(byPath.has(`##조사데이터/${DAY}_김민수(조사DB)/_manifest.json`));
  assert.ok(byPath.has(`##조사데이터/${DAY}_김민수(조사DB)/link_md5.txt`));
  assert.ok(body.files.every((f) => !f.path.includes('계산용') && !f.path.toLowerCase().includes('rst')));

  // 경로 기준 정렬(결정적 순서).
  const paths = body.files.map((f) => f.path);
  assert.deepEqual([...paths].sort(), paths);

  assert.equal(body.access_token, drive.accessToken);
  assert.ok(body.expires_in > 0);
});

test('case_twin_kept_once_other_skipped: 대소문자만 다른 두 rel이 같은 PC 경로면 먼저 온 것만 남고 나머지는 skipped_names에', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const surveyorId = await storage.ensurePath(dbDir(DAY, '김민수'));

  // Drive 순서(orderBy=createdTime)를 직접 통제 — "DB"가 "db"보다 먼저 만들어진 것으로.
  const dirA = `seed-${++seedCounter}`;
  drive.seedFolder(dirA, 'DB', surveyorId, '2026-01-01T00:00:00.000Z');
  drive.seedFile(`seed-${++seedCounter}`, 'a.db', dirA, { md5: MD5_A, size: 10 });
  const dirB = `seed-${++seedCounter}`;
  drive.seedFolder(dirB, 'db', surveyorId, '2026-01-01T00:00:00.100Z');
  drive.seedFile(`seed-${++seedCounter}`, 'A.DB', dirB, { md5: MD5_B, size: 20 });

  const res = await call(handler, adminToken, { action: 'download_list', day: DAY });

  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;
  assert.equal(body.files.length, 1);
  assert.equal(body.files[0].path, `##조사데이터/${DAY}_김민수(조사DB)/DB/a.db`);
  assert.equal(body.files[0].md5, MD5_A);
  assert.deepEqual(body.skipped_names, ['db/A.DB']);
});

test('unsafe_folder_name_lists_its_files: 조사자 폴더 이름이 안전하지 않으면 그 안의 파일을 {folder}/{rel}로 skipped_names에 남긴다', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const dayRootId = await storage.ensurePath(dbDayRoot(DAY));
  const badFolderId = `seed-${++seedCounter}`;
  drive.seedFolder(badFolderId, 'bad:folder(조사DB)', dayRootId);
  drive.seedFile(`seed-${++seedCounter}`, 'a.db', badFolderId, { md5: MD5_A, size: 10 });

  const res = await call(handler, adminToken, { action: 'download_list', day: DAY });

  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;
  assert.deepEqual(body.files, []);
  assert.equal(body.placeholders, 0);
  assert.deepEqual(body.skipped_names, ['bad:folder(조사DB)/a.db']);
});

test('placeholders_excluded: 자리표시(md5 없는 파일)는 빼고 개수만 센다', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  await seedUnder(drive, e, dbDir(DAY, '김민수'), 'DB/a.db', { md5: MD5_A, size: 10 });
  await seedUnder(drive, e, dbDir(DAY, '김민수'), 'DB/b.db', {}); // md5·내용 없음 = 자리표시

  const res = await call(handler, adminToken, { action: 'download_list', day: DAY });

  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;
  assert.equal(body.files.length, 1);
  assert.equal(body.files[0].path, `##조사데이터/${DAY}_김민수(조사DB)/DB/a.db`);
  assert.equal(body.placeholders, 1);
  // 12-15: 뺀 파일의 PC 경로 — iWizard 실행기가 자기 폴더 것이면 다시 받는다
  assert.deepEqual((body as Body & { excluded: string[] }).excluded, [`##조사데이터/${DAY}_김민수(조사DB)/DB/b.db`]);
});

test('missing_day_empty: 그날 폴더가 없으면 files가 빈 배열', async (t) => {
  const { handler, adminToken } = await fullSetup(t);

  const res = await call(handler, adminToken, { action: 'download_list', day: '20260101' });

  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;
  assert.deepEqual(body.files, []);
  assert.equal(body.placeholders, 0);
  assert.deepEqual(body.skipped_names, []);
});

test('unsafe_name_skipped: Windows에 안전하지 않은 이름은 빼고 skipped_names에 남긴다', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  await seedUnder(drive, e, dbDir(DAY, '김민수'), 'DB/good.db', { md5: MD5_A, size: 10 });
  await seedUnder(drive, e, dbDir(DAY, '김민수'), 'DB/bad:name.db', { md5: MD5_B, size: 20 }); // ':' 는 Windows 금지 문자

  const res = await call(handler, adminToken, { action: 'download_list', day: DAY });

  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;
  assert.equal(body.files.length, 1);
  assert.equal(body.files[0].path, `##조사데이터/${DAY}_김민수(조사DB)/DB/good.db`);
  assert.deepEqual(body.skipped_names, ['DB/bad:name.db']);
});

test('token_not_logged: access_token 값은 어떤 로그에도 남지 않는다', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin }) };
  const logged: unknown[] = [];
  const log = (...args: unknown[]) => {
    logged.push(...args);
  };
  const handler = makeHandler(e, pg.fetch, () => NOW, log);
  const adminToken = await tokenFor(e, '배준호', eAdmin);
  await handler(request({ action: 'me' }, { Authorization: `Bearer ${adminToken}` })); // users 표 채우기
  logged.length = 0;

  const res = await call(handler, adminToken, { action: 'download_list', day: DAY });

  assert.equal(res.status, 200);
  const body = (await res.json()) as Body;
  assert.equal(body.access_token, drive.accessToken);
  assert.ok(logged.every((v) => !String(v).includes(drive.accessToken)));
});
