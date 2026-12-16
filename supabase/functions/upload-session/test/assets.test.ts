// asset_sessions 액션(바운더리·링크 SHP 업로드 주소): Drive 경로(도시별), 같은 md5 skip/교체, 확장자별 kind 검사,
// 요청 Origin이 세션 시작에 실리는지. 도시 추가·바운더리 저장 자체는 import.test.ts에.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makeDriveStorage } from '../drive.ts';
import { txtRetry } from '../actions/assets.ts';
import { boundaryDir, mainBoundaryDir, networkDir, networkKsaDir } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-03T00:00:00Z');
const MD5_A = 'a'.repeat(32);
const MD5_B = 'b'.repeat(32);

async function fullSetup(t: TestContext): Promise<{ pg: Pg; handler: (req: Request) => Promise<Response>; env: Env; adminToken: string; drive: FakeDrive }> {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const adminToken = await tokenFor(e, '배준호', eAdmin);
  await handler(request({ action: 'me' }, { Authorization: `Bearer ${adminToken}` })); // users 표 채우기
  return { pg, handler, env: e, adminToken, drive };
}

function request(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://x.test/', { method: 'POST', headers, body: JSON.stringify(body) });
}

function call(handler: (req: Request) => Promise<Response>, token: string, body: unknown): Promise<Response> {
  return handler(request(body, { Authorization: `Bearer ${token}` }));
}

async function createCity(handler: (req: Request) => Promise<Response>, token: string, name: string): Promise<number> {
  const res = await call(handler, token, { action: 'city_create', name });
  return ((await res.json()) as { id: number }).id;
}

// id는 ASCII로만 — FakeDrive가 Location 헤더 등에 id를 그대로(인코딩 없이) 싣는 자리가 있어, 한글이 들어가면
// Headers가 거부한다(실제 Drive id는 항상 ASCII라 실물 코드엔 없는 문제, 테스트 더블만의 제약).
let seedCounter = 0;
async function seedAsset(
  drive: FakeDrive,
  e: Env,
  dirNames: string[],
  name: string,
  opts: { md5?: string; size?: number },
): Promise<void> {
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(dirNames);
  drive.seedFile(`seed-${++seedCounter}`, name, folder, opts);
}

test('network_path_per_city: 도시마다 네트워크_링크 폴더가 따로 생긴다', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const cityA = await createCity(handler, adminToken, '시A');
  const cityB = await createCity(handler, adminToken, '시B');

  const resA = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityA,
    files: [{ kind: 'network', name: 'link.shp', size: 10, md5: MD5_A }],
  });
  const resB = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityB,
    files: [{ kind: 'network', name: 'link.shp', size: 10, md5: MD5_A }],
  });

  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const dirA = await storage.findPath(networkDir('시A'));
  const dirB = await storage.findPath(networkDir('시B'));
  assert.ok(dirA && dirB && dirA !== dirB);
  assert.ok(await storage.findFile(dirA!, 'link.shp'));
  assert.ok(await storage.findFile(dirB!, 'link.shp'));
});

test('asset_session_carries_origin: 허용된 Origin은 세션 시작 요청 헤더에 실리고, 없거나 허용 밖이면 안 실린다', async (t) => {
  const { pg, adminToken, drive, env: e } = await fullSetup(t);
  const handler = makeHandler({ ...e, APP_ORIGINS: 'https://app.test' }, pg.fetch, () => NOW, quiet);
  const cityId = await createCity(handler, adminToken, '테스트시');

  drive.calls.length = 0;
  const withOrigin = await handler(
    request(
      { action: 'asset_sessions', city_id: cityId, files: [{ kind: 'boundary', name: 'b.shp', size: 10, md5: MD5_A }] },
      { Authorization: `Bearer ${adminToken}`, Origin: 'https://app.test' },
    ),
  );
  assert.equal(withOrigin.status, 200);
  const startA = drive.calls.find((c) => c.method === 'PATCH' && c.url.includes('uploadType=resumable'));
  assert.equal(startA?.headers.get('Origin'), 'https://app.test');

  drive.calls.length = 0;
  const withoutOrigin = await handler(
    request(
      { action: 'asset_sessions', city_id: cityId, files: [{ kind: 'boundary', name: 'c.shp', size: 10, md5: MD5_B }] },
      { Authorization: `Bearer ${adminToken}` },
    ),
  );
  assert.equal(withoutOrigin.status, 200);
  const startB = drive.calls.find((c) => c.method === 'PATCH' && c.url.includes('uploadType=resumable'));
  assert.equal(startB?.headers.get('Origin'), null);
});

test('asset_same_md5_skips: 같은 이름·같은 md5면 skip, 다르면 그 파일을 새 내용으로 교체', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  await seedAsset(drive, e, boundaryDir('테스트시'), 'b.shp', { md5: MD5_A, size: 10 });

  const skip = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityId,
    files: [{ kind: 'boundary', name: 'b.shp', size: 10, md5: MD5_A }],
  });
  assert.equal(skip.status, 200);
  assert.deepEqual((await skip.json()) as { results: unknown[] }, { results: [{ name: 'b.shp', skip: true }] });

  const replace = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityId,
    files: [{ kind: 'boundary', name: 'b.shp', size: 20, md5: MD5_B }],
  });
  assert.equal(replace.status, 200);
  const replaceBody = (await replace.json()) as { results: { name: string; url?: string }[] };
  assert.ok(replaceBody.results[0].url && replaceBody.results[0].url.length > 0);
});

test('asset_bad_extension_400: 허용되지 않는 확장자는 400', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const res = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityId,
    files: [{ kind: 'boundary', name: 'b.exe', size: 10, md5: MD5_A }],
  });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('network_rejects_txt: network kind는 .txt를 받지 않는다', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const res = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityId,
    files: [{ kind: 'network', name: 'link.txt', size: 10, md5: MD5_A }],
  });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('boundary_txt_path_and_extension: boundary_txt는 바운더리/{도시}/txt/에, .txt만 허용', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');

  const badExt = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityId,
    files: [{ kind: 'boundary_txt', name: 'sum.shp', size: 10, md5: MD5_A }],
  });
  assert.equal(badExt.status, 400);

  const ok = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityId,
    files: [{ kind: 'boundary_txt', name: 'sum.txt', size: 10, md5: MD5_A }],
  });
  assert.equal(ok.status, 200);

  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const txtDir = await storage.findPath([...boundaryDir('테스트시'), 'txt']);
  assert.ok(txtDir);
  assert.ok(await storage.findFile(txtDir!, 'sum.txt'));
});

test('asset_sessions_unknown_city_404: 없는 도시는 404', async (t) => {
  const { handler, adminToken } = await fullSetup(t);

  const res = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: 999,
    files: [{ kind: 'boundary', name: 'b.shp', size: 10, md5: MD5_A }],
  });

  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not_found' });
});

test('asset_sessions_bounded_concurrency: 파일별 Drive 작업은 4개씩 동시에, 결과 순서는 요청 순서 그대로', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  let inflight = 0;
  let peak = 0;
  // 세션 시작(PATCH …uploadType=resumable)만 잠깐 붙잡아 겹치는 개수를 잰다 — 나중에 보낸 것이 먼저 끝나게도 섞는다.
  let n = 0;
  const pg = await makePg(async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    if (!u.includes('uploadType=resumable')) return drive.fetch(url, init);
    inflight++;
    peak = Math.max(peak, inflight);
    await new Promise((r) => setTimeout(r, 30 - (n++ % 4) * 7));
    inflight--;
    return drive.fetch(url, init);
  });
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const token = await tokenFor(e, '배준호', eAdmin);
  await call(handler, token, { action: 'me' });
  const cityId = await createCity(handler, token, '동시시');

  const files = Array.from({ length: 10 }, (_, i) => ({ kind: 'boundary', name: `f${i}.dbf`, size: 10, md5: MD5_A }));
  const res = await call(handler, token, { action: 'asset_sessions', city_id: cityId, files });
  assert.equal(res.status, 200);
  const { results } = (await res.json()) as { results: { name: string; url: string }[] };
  assert.deepEqual(results.map((r) => r.name), files.map((f) => f.name));
  // 각 주소가 그 이름의 파일을 가리킨다(순서가 섞여 다른 파일 주소가 붙지 않았다)
  for (const r of results) {
    const target = new URL(r.url).searchParams.get('target')!;
    assert.equal(drive.files.get(target)?.name, r.name);
  }
  assert.ok(peak > 1 && peak <= 4, `peak ${peak}`);
});

// ---- link_files · asset_get (5차 B): 지도가 그 도시 링크 SHP를 바로 읽는다 ----
async function surveyorToken(pg: Pg, e: Env, name: string, active = true): Promise<string> {
  const entry = await pinEntry('2222', 'cd'.repeat(16));
  await pg.query('insert into users (name, pin_entry, is_admin, is_surveyor, active) values ($1, $2, false, true, $3)', [name, entry, active]);
  return tokenFor(e, name, entry);
}

test('asset_get: 관리자·조사자 모두 링크 파일 바이트를 그대로 받는다, 목록은 링크 폴더 바로 밑 SHP 묶음만', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시L');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(networkDir('시L'));
  const bytes = new Uint8Array([0, 1, 2, 200, 255, 128]);
  drive.seedFile('seed-link-shp', 'Link.shp', folder, { bytes });
  drive.seedFile('seed-link-dbf', 'Link.dbf', folder, { bytes: new Uint8Array([9]) });
  drive.seedFile('seed-link-txt', 'note.txt', folder, { content: 'x' }); // SHP 묶음 아님 — 목록에서 빠진다
  drive.seedFile('seed-link-ph', 'Link.shx', folder, { size: 10 }); // 자리표시(md5 없음) — 빠진다
  const sv = await surveyorToken(pg, e, '조사원');

  for (const tok of [adminToken, sv]) {
    const list = await call(handler, tok, { action: 'link_files', city_id: city });
    assert.equal(list.status, 200);
    const files = ((await list.json()) as { files: { name: string; md5: string }[] }).files.sort((a, b) => a.name.localeCompare(b.name));
    assert.deepEqual(files.map((f) => f.name), ['Link.dbf', 'Link.shp']);
    assert.ok(files.every((f) => /^[0-9a-f]{32}$/.test(f.md5))); // 화면이 브라우저 보관 열쇠로 쓴다
    const res = await call(handler, tok, { action: 'asset_get', city_id: city, kind: 'link', name: 'Link.shp' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'application/octet-stream');
    assert.equal(res.headers.get('Content-Length'), String(bytes.length));
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
  }
});

test('asset_get: 이상한 이름 400, 없는 파일 404, 상한 넘으면 413, 비활성 사용자·토큰 없음 401, 링크 폴더 없는 도시 빈 목록', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시M');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(networkDir('시M'));
  drive.seedFile('seed-big', 'big.shp', folder, { md5: MD5_A, size: 151 * 1024 * 1024 });
  const status = async (tok: string, body: Record<string, unknown>) => (await call(handler, tok, { action: 'asset_get', city_id: city, kind: 'link', ...body })).status;

  for (const name of ['../x.shp', 'a/b.shp', 'x.txt', '', 5]) assert.equal(await status(adminToken, { name }), 400, String(name));
  assert.equal(await status(adminToken, { name: 'x.shp', kind: 'boundary' }), 400);
  assert.equal(await status(adminToken, { name: 'none.shp' }), 404);
  assert.equal(await status(adminToken, { name: 'big.shp' }), 413);
  const off = await surveyorToken(pg, e, '퇴사자', false);
  assert.equal(await status(off, { name: 'big.shp' }), 401); // 비활성은 토큰부터 안 통한다
  assert.equal((await handler(request({ action: 'asset_get', city_id: city, kind: 'link', name: 'big.shp' }))).status, 401);
  // 링크 폴더가 없는 도시: 목록은 빈 것, 파일은 404
  await pg.query("insert into cities (name) values ('폴더없음')");
  const [{ id }] = (await pg.query("select id from cities where name = '폴더없음'")) as { id: number }[];
  const list = await call(handler, adminToken, { action: 'link_files', city_id: Number(id) });
  assert.deepEqual(await list.json(), { files: [], compact: null });
  assert.equal((await call(handler, adminToken, { action: 'asset_get', city_id: Number(id), kind: 'link', name: 'x.shp' })).status, 404);
});

// ---- txt_files · asset_get(boundary_txt): 현황 표의 바운더리별 [txt] 내려받기 ----
test('txt_files·asset_get boundary_txt: 조사자도 txt 폴더 이름 목록·바이트를 받는다, 폴더는 그 도시 txt 폴더로만', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시T');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const txtDir = await storage.ensurePath([...boundaryDir('시T'), 'txt']);
  const mainDir = await storage.ensurePath([...mainBoundaryDir('시T'), 'txt']);
  drive.seedFile('seed-t1', 'ZD_001.txt', txtDir, { content: '[Polygon]\n1 2\n' });
  drive.seedFile('seed-t2', 'ZD_002.TXT', txtDir, { content: 'y' });
  drive.seedFile('seed-t3', 'ZD_003.txt', txtDir, { size: 10 }); // 자리표시(올리다 멈춤) — 빠진다
  drive.seedFile('seed-t4', 'a.shp', txtDir, { content: 'z' }); // txt 아님 — 빠진다
  drive.seedFile('seed-m1', 'X1.txt', mainDir, { content: 'm' });
  const bndDir = await storage.findPath(boundaryDir('시T'));
  drive.seedFile('seed-shp', 'up.txt', bndDir!, { content: 'up' }); // txt 폴더 밖(상위) — 받을 수 없다
  const sv = await surveyorToken(pg, e, '조사원T');

  for (const tok of [adminToken, sv]) {
    const list = await call(handler, tok, { action: 'txt_files', city_id: city });
    assert.equal(list.status, 200);
    const out = (await list.json()) as { alley: string[]; main: string[] };
    assert.deepEqual(out.alley.sort(), ['ZD_001.txt', 'ZD_002.TXT']);
    assert.deepEqual(out.main, ['X1.txt']);
    const res = await call(handler, tok, { action: 'asset_get', city_id: city, kind: 'boundary_txt', name: 'ZD_001.txt' });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '[Polygon]\n1 2\n');
    const m = await call(handler, tok, { action: 'asset_get', city_id: city, kind: 'boundary_main_txt', name: 'X1.txt' });
    assert.equal(await m.text(), 'm');
  }
  const status = async (body: Record<string, unknown>) => (await call(handler, sv, { action: 'asset_get', city_id: city, ...body })).status;
  for (const name of ['../up.txt', '..', 'txt/ZD_001.txt', 'a.shp', '', 7]) assert.equal(await status({ kind: 'boundary_txt', name }), 400, String(name));
  assert.equal(await status({ kind: 'boundary', name: 'ZD_001.txt' }), 400); // 업로드 종류 이름이라도 읽기 표에 없으면 400
  assert.equal(await status({ kind: '__proto__', name: 'ZD_001.txt' }), 400);
  assert.equal(await status({ kind: 'boundary_txt', name: 'up.txt' }), 404); // 상위 폴더 파일은 txt 폴더에서 안 보인다
  assert.equal(await status({ kind: 'boundary_txt', name: 'X1.txt' }), 404); // 메인 폴더 파일을 골목 종류로는 못 받는다
  assert.equal(await status({ kind: 'boundary_txt', name: 'ZD_003.txt' }), 404); // 자리표시
  assert.equal(await status({ kind: 'boundary_txt', name: 'none.txt' }), 404);
  assert.equal((await handler(request({ action: 'txt_files', city_id: city }))).status, 401);
  const off = await surveyorToken(pg, e, '퇴사자T', false);
  assert.equal((await call(handler, off, { action: 'asset_get', city_id: city, kind: 'boundary_txt', name: 'ZD_001.txt' })).status, 401);
  // 다른 도시 이름으로는 이 도시 txt가 안 보인다
  const other = await createCity(handler, adminToken, '시U');
  assert.equal((await call(handler, sv, { action: 'asset_get', city_id: other, kind: 'boundary_txt', name: 'ZD_001.txt' })).status, 404);
  assert.deepEqual(await (await call(handler, sv, { action: 'txt_files', city_id: other })).json(), { alley: [], main: [], alley_auto: [], main_auto: [] });
});

// 88차: 엔진이 만든 링크 txt(txt_auto/) — txt_files의 alley_auto·main_auto, asset_get·txt_texts *_txt_auto. 올린 txt 목록과 섞이지 않는다.
test('txt_files·asset_get·txt_texts *_txt_auto: 엔진 링크 txt는 따로 목록, 조사자도 받는다', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시AU');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const auto = await storage.ensurePath([...boundaryDir('시AU'), 'txt_auto']);
  const mainAuto = await storage.ensurePath([...mainBoundaryDir('시AU'), 'txt_auto']);
  drive.seedFile('seed-a1', 'ZD_009.txt', auto, { content: 'auto' });
  drive.seedFile('seed-a2', '_keys.json', auto, { content: '{}' }); // 엔진 열쇠 — txt 아님, 빠진다
  drive.seedFile('seed-a3', '77.txt', mainAuto, { content: 'main auto' });
  const sv = await surveyorToken(pg, e, '조사원AU');
  const list = (await (await call(handler, sv, { action: 'txt_files', city_id: city })).json()) as Record<string, string[]>;
  assert.deepEqual(list, { alley: [], main: [], alley_auto: ['ZD_009.txt'], main_auto: ['77.txt'] });
  assert.equal(await (await call(handler, sv, { action: 'asset_get', city_id: city, kind: 'boundary_txt_auto', name: 'ZD_009.txt' })).text(), 'auto');
  assert.equal(await (await call(handler, sv, { action: 'asset_get', city_id: city, kind: 'boundary_main_txt_auto', name: '77.txt' })).text(), 'main auto');
  assert.equal((await call(handler, sv, { action: 'asset_get', city_id: city, kind: 'boundary_txt', name: 'ZD_009.txt' })).status, 404); // 올린 txt 종류로는 안 보인다
  assert.equal((await call(handler, sv, { action: 'asset_get', city_id: city, kind: 'boundary_txt_auto', name: '_keys.json' })).status, 400);
  const tt = (await (await call(handler, sv, { action: 'txt_texts', city_id: city, kind: 'boundary_txt_auto', names: ['ZD_009.txt'] })).json()) as { texts: Record<string, string> };
  assert.deepEqual(tt.texts, { 'ZD_009.txt': 'auto' });
});

// 81차: 링크 묶음 [내려받기] = 올린 링크 SHP — main_files(메인도로 폴더 바로 밑 SHP 묶음) · asset_get boundary_main
test('main_files·asset_get boundary_main: 조사자도 메인도로 폴더 SHP 묶음 목록·바이트를 받는다, txt·하위 폴더·자리표시는 빠진다', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시MS');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const dir = await storage.ensurePath(mainBoundaryDir('시MS'));
  const txtDir = await storage.ensurePath([...mainBoundaryDir('시MS'), 'txt']);
  const bytes = new Uint8Array([3, 0, 0, 0, 255]);
  drive.seedFile('seed-ms1', 'RK1.shp', dir, { bytes });
  drive.seedFile('seed-ms2', 'RK1.dbf', dir, { content: 'd' });
  drive.seedFile('seed-ms3', 'RK1.shx', dir, { size: 10 }); // 자리표시 — 빠진다
  drive.seedFile('seed-ms4', 'note.txt', dir, { content: 'x' }); // SHP 묶음 아님
  drive.seedFile('seed-ms5', 'M-R1.txt', txtDir, { content: 't' }); // 하위 폴더
  const sv = await surveyorToken(pg, e, '조사원MS');
  for (const tok of [adminToken, sv]) {
    const list = await call(handler, tok, { action: 'main_files', city_id: city });
    assert.equal(list.status, 200);
    const files = ((await list.json()) as { files: { name: string; md5: string }[] }).files;
    assert.deepEqual(files.map((f) => f.name).sort(), ['RK1.dbf', 'RK1.shp']);
    assert.ok(files.every((f) => /^[0-9a-f]{32}$/.test(f.md5)));
    const res = await call(handler, tok, { action: 'asset_get', city_id: city, kind: 'boundary_main', name: 'RK1.shp' });
    assert.equal(res.status, 200);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
  }
  const status = async (name: unknown) => (await call(handler, sv, { action: 'asset_get', city_id: city, kind: 'boundary_main', name })).status;
  for (const name of ['../RK1.shp', 'txt/M-R1.txt', 'M-R1.txt', 'note.txt']) assert.equal(await status(name), 400, String(name));
  assert.equal(await status('RK1.shx'), 404);
  assert.equal(await status('none.shp'), 404);
  assert.equal((await handler(request({ action: 'main_files', city_id: city }))).status, 401);
  const other = await createCity(handler, adminToken, '시MT');
  assert.deepEqual(await (await call(handler, sv, { action: 'main_files', city_id: other })).json(), { files: [] });
});

// ---- 52차 txt_texts: 다시 계산이 txt 여러 개를 txt_files와 같은 목록의 id로 한 번에 ----
type TxtOut = { texts: Record<string, string>; failed: Record<string, string>; meta: Record<string, { encoding: string; bytes: number }> };
test('txt_texts: 목록에 보인 것은 다 읽는다(이상한 이름·.TXT·같은 이름 둘), 이유 있는 실패, 인증·입력 검사', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시X');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const dir = await storage.ensurePath([...boundaryDir('시X'), 'txt']);
  const mainDir = await storage.ensurePath([...mainBoundaryDir('시X'), 'txt']);
  drive.seedFile('x1', 'ZD_001.txt', dir, { content: 'one' });
  drive.seedFile('x2', 'zd 002 (사본):?.TXT', dir, { content: '둘' }); // validSegment가 거절하는 이름 — asset_get은 400이었다
  drive.seedFile('x3', 'dup.txt', dir, { content: 'first' });
  drive.seedFile('x4', 'dup.txt', dir, { content: 'second' }); // 같은 이름 — 목록과 같이 먼저 만든 것
  drive.seedFile('x5', 'native.txt', dir, {}); // Google 문서 형식(md5·size 없음) 또는 올리는 중
  drive.seedFile('x6', 'big.txt', dir, { md5: MD5_A, size: 1024 * 1024 + 1 });
  drive.seedFile('m1', 'M1.txt', mainDir, { content: 'main' });
  const sv = await surveyorToken(pg, e, '조사원X');
  const names = ['ZD_001.txt', 'zd 002 (사본):?.TXT', 'dup.txt', 'native.txt', 'big.txt', 'none.txt', 'M1.txt'];

  const list = (await (await call(handler, sv, { action: 'txt_files', city_id: city })).json()) as { alley: string[] };
  const res = await call(handler, sv, { action: 'txt_texts', city_id: city, kind: 'boundary_txt', names });
  assert.equal(res.status, 200);
  const out = (await res.json()) as TxtOut;
  assert.deepEqual(out.texts, { 'ZD_001.txt': 'one', 'zd 002 (사본):?.TXT': '둘', 'dup.txt': 'first' });
  assert.deepEqual(out.failed, { 'native.txt': 'not_ready', 'big.txt': 'too_large', 'none.txt': 'not_found', 'M1.txt': 'not_found' });
  for (const n of list.alley.filter((n) => n !== 'big.txt')) assert.ok(n in out.texts, `목록에 있는데 못 읽음: ${n}`); // 목록 = 읽기
  const main = (await (await call(handler, sv, { action: 'txt_texts', city_id: city, kind: 'boundary_main_txt', names: ['M1.txt'] })).json()) as TxtOut;
  assert.deepEqual(main, { texts: { 'M1.txt': 'main' }, failed: {}, meta: { 'M1.txt': { encoding: 'utf-8', bytes: 4 } } });
  // 예전 길(asset_get 한 장씩)이 목록에 보인 파일을 못 받던 원인 재현: 이름 검사(validSegment) 400 · 내용 없는 파일 404
  const get = async (name: string) => (await call(handler, sv, { action: 'asset_get', city_id: city, kind: 'boundary_txt', name })).status;
  assert.deepEqual([await get('zd 002 (사본):?.TXT'), await get('native.txt'), await get('ZD_001.txt')], [400, 404, 200]);

  const status = async (tok: string | null, body: Record<string, unknown>) => {
    const b = { action: 'txt_texts', city_id: city, kind: 'boundary_txt', names: ['ZD_001.txt'], ...body };
    return (await (tok ? call(handler, tok, b) : handler(request(b)))).status;
  };
  assert.equal(await status(null, {}), 401);
  assert.equal(await status(await surveyorToken(pg, e, '퇴사자X', false), {}), 401);
  for (const bad of [{ kind: 'link' }, { kind: 'boundary' }, { names: [] }, { names: 'ZD_001.txt' }, { names: [5] }, { names: [''] },
    { names: Array.from({ length: 101 }, (_, i) => `${i}.txt`) }, { city_id: 0 }]) assert.equal(await status(adminToken, bad), 400, JSON.stringify(bad).slice(0, 60));
  assert.equal(await status(adminToken, { names: Array.from({ length: 100 }, (_, i) => `${i}.txt`) }), 200); // 100개까지
  // 다른 도시: 폴더 없음 → 전부 not_found
  const other = await createCity(handler, adminToken, '시Y');
  assert.deepEqual(await (await call(handler, sv, { action: 'txt_texts', city_id: other, kind: 'boundary_txt', names: ['ZD_001.txt'] })).json(), { texts: {}, failed: { 'ZD_001.txt': 'not_found' }, meta: {} });
});

const u16 = (s: string, be = false) => {
  const b = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    b[2 * i + (be ? 1 : 0)] = c & 255;
    b[2 * i + (be ? 0 : 1)] = c >> 8;
  }
  return b;
};
const cat = (...parts: (Uint8Array | number[])[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
// 54차: Drive txt가 UTF-16(메모장 "유니코드")·BOM이면 res.text()(UTF-8)로 머리가 깨져 bad_txt였다 — 바이트로 받아 알아보고 푼다.
test('txt_texts: UTF-16 LE/BE·UTF-8 BOM·BOM 없는 UTF-16을 풀어 주고, 인코딩·바이트 수를 meta로', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시E');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const dir = await storage.ensurePath([...boundaryDir('시E'), 'txt']);
  const txt = '# KSA Explorer drive area v2\r\n[Polygon]\r\n24.79381 46.63089\r\n[SelectedLinkOffsets]\r\n';
  const le = u16(txt);
  const be = u16(txt, true);
  const files: [string, Uint8Array][] = [
    ['le.txt', cat([0xff, 0xfe], le)],
    ['be.txt', cat([0xfe, 0xff], be)],
    ['bom.txt', cat([0xef, 0xbb, 0xbf], new TextEncoder().encode(txt))],
    ['nobom.txt', le],
  ];
  for (const [n, b] of files) drive.seedFile(n, n, dir, { bytes: b });
  const out = (await (await call(handler, adminToken, { action: 'txt_texts', city_id: city, kind: 'boundary_txt', names: files.map(([n]) => n) })).json()) as TxtOut;
  assert.deepEqual(out.failed, {});
  for (const [n] of files) assert.equal(out.texts[n], txt, n);
  assert.deepEqual(Object.fromEntries(Object.entries(out.meta).map(([n, m]) => [n, m.encoding])), { 'le.txt': 'utf-16le', 'be.txt': 'utf-16be', 'bom.txt': 'utf-8-bom', 'nobom.txt': 'utf-16le' });
  assert.equal(out.meta['le.txt'].bytes, le.length + 2);
});

test('txt_texts: Drive 한도(429·403 rateLimit)·5xx는 다시 시도해 받고, 계속 막히면 그 파일만 이유와 함께 실패', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const saved = txtRetry.delays;
  txtRetry.delays = [0, 0, 0];
  t.after(() => (txtRetry.delays = saved));
  const city = await createCity(handler, adminToken, '시R');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const dir = await storage.ensurePath([...boundaryDir('시R'), 'txt']);
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) drive.seedFile(id, `${id}.txt`, dir, { content: id });
  drive.mediaErrors.set('r1', { status: 429, reason: 'rateLimitExceeded', times: 2 });
  drive.mediaErrors.set('r2', { status: 403, reason: 'userRateLimitExceeded', times: 3 });
  drive.mediaErrors.set('r3', { status: 503, reason: 'backendError', times: 1 });
  drive.mediaErrors.set('r4', { status: 403, reason: 'userRateLimitExceeded', times: 99 }); // 끝까지 막힘
  drive.mediaErrors.set('r5', { status: 500, reason: 'backendError', times: 99 });
  const out = (await (await call(handler, adminToken, { action: 'txt_texts', city_id: city, kind: 'boundary_txt', names: ['r1.txt', 'r2.txt', 'r3.txt', 'r4.txt', 'r5.txt'] })).json()) as TxtOut;
  assert.deepEqual(out.texts, { 'r1.txt': 'r1', 'r2.txt': 'r2', 'r3.txt': 'r3' });
  assert.deepEqual(out.failed, { 'r4.txt': 'rate_limited', 'r5.txt': 'drive_error' });
  const media = (id: string) => drive.calls.filter((c) => c.url.includes(`/files/${id}?alt=media`)).length;
  // 12-17: Drive 읽기 자체가 잠깐 오류면 2번 더(최대 3번) — 그 위에 txt_texts가 다시 최대 3번(r4 = 4 × 3)
  assert.deepEqual(['r1', 'r2', 'r3', 'r4'].map(media), [3, 4, 2, 12]);
});

test('txt_texts: 응답 글 합 상한 — 넘는 이름은 budget(화면이 다음 묶음으로), 첫 파일은 늘 받는다', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시B');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const dir = await storage.ensurePath([...boundaryDir('시B'), 'txt']);
  const big = 'x'.repeat(900 * 1024); // 900 KB × 5 = 4.5 MB > 4 MB
  for (let i = 1; i <= 5; i++) drive.seedFile(`b${i}`, `b${i}.txt`, dir, { content: big });
  const out = (await (await call(handler, adminToken, { action: 'txt_texts', city_id: city, kind: 'boundary_txt', names: ['b1.txt', 'b2.txt', 'b3.txt', 'b4.txt', 'b5.txt'] })).json()) as TxtOut;
  assert.deepEqual(Object.keys(out.texts).sort(), ['b1.txt', 'b2.txt', 'b3.txt', 'b4.txt']);
  assert.deepEqual(out.failed, { 'b5.txt': 'budget' });
});

test('asset_sessions: boundary_main은 조사구역_바운더리/{도시}/메인도로/ 밑으로', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시N');
  const res = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: city,
    files: [{ kind: 'boundary_main', name: 'main.shp', size: 10, md5: MD5_A }, { kind: 'boundary_main_txt', name: 'M1.txt', size: 3, md5: MD5_B }],
  });
  assert.equal(res.status, 200);
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const dir = await storage.findPath([...boundaryDir('시N'), '메인도로']);
  assert.ok(dir);
  assert.ok(await storage.findFile(dir!, 'main.shp'));
  assert.ok(await storage.findFile((await storage.findPath([...boundaryDir('시N'), '메인도로', 'txt']))!, 'M1.txt'));
});

// ---- Plan 4 T4: KSA 도로망(network_ksa) ----
const KSA_FILES = ['_link.dat', '_vertex.dat', '_linkBound.dat', 'LINK.dbf'];

test('network_ksa_names_only: 네 이름만(대소문자 무시, Drive엔 정해진 모양), 다른 이름은 400', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '시K');
  for (const name of ['link.dat', '_node.dat', 'link.dbf.bak', 'MAPDATA.dbf', '_link.shp']) {
    const res = await call(handler, adminToken, { action: 'asset_sessions', city_id: cityId, files: [{ kind: 'network_ksa', name, size: 10, md5: MD5_A }] });
    assert.equal(res.status, 400, name);
  }
  const ok = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityId,
    files: [
      { kind: 'network_ksa', name: '_LINK.DAT', size: 10, md5: MD5_A },
      { kind: 'network_ksa', name: '_vertex.dat', size: 10, md5: MD5_A },
      { kind: 'network_ksa', name: '_linkbound.dat', size: 10, md5: MD5_A },
      { kind: 'network_ksa', name: 'link.dbf', size: 10, md5: MD5_A },
    ],
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(((await ok.json()) as { results: { name: string }[] }).results.map((r) => r.name), KSA_FILES);
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const dir = await storage.findPath(networkKsaDir('시K'));
  assert.ok(dir);
  assert.deepEqual([...(await storage.listTree(dir!)).keys()].sort(), [...KSA_FILES].sort()); // 화면이 보낸 대소문자가 아니라 정해진 이름
});

test('city_create_makes_ksa_dir · network_ksa_ensures_dir: 새 도시는 KSA 폴더까지, 폴더 없는 기존 도시도 올릴 때 만든다', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  await createCity(handler, adminToken, '새시');
  assert.ok(await storage.findPath(networkKsaDir('새시')));

  const [{ id }] = (await pg.query("insert into cities (name) values ('옛시') returning id")) as { id: number }[];
  assert.equal(await storage.findPath(networkKsaDir('옛시')), null);
  const res = await call(handler, adminToken, { action: 'asset_sessions', city_id: id, files: [{ kind: 'network_ksa', name: '_link.dat', size: 10, md5: MD5_A }] });
  assert.equal(res.status, 200);
  assert.ok(await storage.findFile((await storage.findPath(networkKsaDir('옛시')))!, '_link.dat'));
});

test('network_ksa_finish: 네 파일이 Drive에 다 있으면 _link.dat의 Drive md5를 저장, 하나라도 없으면 409·저장 안 함', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '시M');
  const md5Of = async () => ((await pg.query('select network_md5 from cities where id = $1', [cityId])) as { network_md5: string | null }[])[0].network_md5;

  await seedAsset(drive, e, networkKsaDir('시M'), '_link.dat', { md5: MD5_A, size: 10 });
  await seedAsset(drive, e, networkKsaDir('시M'), '_vertex.dat', { md5: MD5_B, size: 10 });
  await seedAsset(drive, e, networkKsaDir('시M'), '_linkBound.dat', { md5: MD5_B, size: 10 });
  const sent = { '_link.dat': MD5_A, '_vertex.dat': MD5_B, '_linkBound.dat': MD5_B, 'LINK.dbf': MD5_B }; // 화면이 확인한 값
  const partial = await call(handler, adminToken, { action: 'network_ksa_finish', city_id: cityId, md5: sent });
  assert.equal(partial.status, 409);
  assert.deepEqual(await partial.json(), { error: 'network_incomplete' });
  assert.equal(await md5Of(), null);

  await seedAsset(drive, e, networkKsaDir('시M'), 'LINK.dbf', { md5: MD5_B, size: 10 });
  const ok = await call(handler, adminToken, { action: 'network_ksa_finish', city_id: cityId, md5: sent });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { network_md5: MD5_A });
  assert.equal(await md5Of(), MD5_A);

  const missing = await call(handler, adminToken, { action: 'network_ksa_finish', city_id: 999, md5: sent });
  assert.equal(missing.status, 404);
});

test('network_ksa_finish_mismatch: 화면이 확인한 md5와 Drive가 하나라도 다르면 409 network_mismatch·저장 안 함, md5 모양이 틀리면 400', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '시X');
  // 앞 시도가 새 _link.dat만 올리고 멈춰 옛 _vertex.dat(MD5_A)가 남은 상태 — 화면은 새 _vertex.dat(MD5_B)를 확인했다고 보냄
  await seedAsset(drive, e, networkKsaDir('시X'), '_link.dat', { md5: MD5_B, size: 10 });
  await seedAsset(drive, e, networkKsaDir('시X'), '_vertex.dat', { md5: MD5_A, size: 10 });
  await seedAsset(drive, e, networkKsaDir('시X'), '_linkBound.dat', { md5: MD5_B, size: 10 });
  await seedAsset(drive, e, networkKsaDir('시X'), 'LINK.dbf', { md5: MD5_B, size: 10 });
  const sent = { '_link.dat': MD5_B, '_vertex.dat': MD5_B, '_linkBound.dat': MD5_B, 'LINK.dbf': MD5_B };
  const res = await call(handler, adminToken, { action: 'network_ksa_finish', city_id: cityId, md5: sent });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'network_mismatch' });
  assert.deepEqual(await pg.query('select network_md5 from cities where id = $1', [cityId]), [{ network_md5: null }]);
  for (const md5 of [undefined, { ...sent, '_link.dat': 'X'.repeat(32) }, { '_link.dat': MD5_B }, { ...sent, extra: MD5_B }]) {
    const bad = await call(handler, adminToken, { action: 'network_ksa_finish', city_id: cityId, md5 });
    assert.equal(bad.status, 400, JSON.stringify(md5));
  }
});

test('network_ksa_status: 관리자는 도시 network_md5(없으면 null)를 받는다, 조사자 403', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '시Q');
  const before = await call(handler, adminToken, { action: 'network_ksa_status', city_id: cityId });
  assert.deepEqual(await before.json(), { network_md5: null });
  await pg.query('update cities set network_md5 = $2 where id = $1', [cityId, MD5_A]);
  const after = await call(handler, adminToken, { action: 'network_ksa_status', city_id: cityId });
  assert.deepEqual(await after.json(), { network_md5: MD5_A });
  await pg.query("insert into users (name, pin_entry, is_admin) values ('조사자', 'y', false)");
  await assert.rejects(pg.query("select app_city_network_md5('조사자', $1)", [cityId]), /forbidden/);
});

test('app_city_set_network_md5: 관리자만, md5 모양(소문자 hex 32) 아니면 bad_request', async (t) => {
  const { pg } = await fullSetup(t);
  await pg.query("insert into users (name, pin_entry, is_admin) values ('조사자', 'y', false)");
  const [{ id }] = (await pg.query("insert into cities (name) values ('시S') returning id")) as { id: number }[];
  await assert.rejects(pg.query("select app_city_set_network_md5('조사자', $1, $2)", [id, MD5_A]), /forbidden/);
  await assert.rejects(pg.query("select app_city_set_network_md5('배준호', $1, 'ABC')", [id]), /bad_request/);
  await pg.query("select app_city_set_network_md5('배준호', $1, $2)", [id, MD5_A]);
  assert.deepEqual(await pg.query('select network_md5 from cities where id = $1', [id]), [{ network_md5: MD5_A }]);
});

test('asset_create_only_never_overwrites: create_only면 다 올라간 같은 이름 파일은 내용이 달라도 skip, 없는 이름은 새 주소', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '테스트시');
  await seedAsset(drive, e, boundaryDir('테스트시'), 'b.shp', { md5: MD5_A, size: 10 });

  const res = await call(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityId,
    files: [
      { kind: 'boundary', name: 'b.shp', size: 20, md5: MD5_B, create_only: true },
      { kind: 'boundary', name: 'new.shp', size: 20, md5: MD5_B, create_only: true },
    ],
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { results: { name: string; url?: string; skip?: boolean }[] };
  assert.deepEqual(body.results[0], { name: 'b.shp', skip: true, differs: true }); // 32차: 내용이 다르다는 표시
  assert.ok(body.results[1].url);
  assert.equal(drive.calls.filter((c) => c.method === 'PATCH' && c.url.includes('/files/seed-')).length, 0, '기존 파일 메타·내용 안 건드림');

  const bad = await call(handler, adminToken, {
    action: 'asset_sessions', city_id: cityId, files: [{ kind: 'boundary', name: 'c.shp', size: 20, md5: MD5_B, create_only: 1 }],
  });
  assert.equal(bad.status, 400);
});

// ---- 21차: 링크 경량 파일(.ksl, 지도 표시 전용 — 원본 SHP·DBF는 그대로) ----
const ksl = (shp: string, dbf: string, v = 2) => `links-v${v}-${shp}-${dbf}.ksl`; // 45차: 지금 판 v2

test('link_compact: 관리자만, 이름은 원본 md5 모양만, 상한 넘으면 413, 그 도시 네트워크_링크 폴더로 + 옛 .ksl은 휴지통(리뷰 M1)', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시K');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(networkDir('시K'));
  drive.seedFile('seed-k-shp', 'link.shp', folder, { md5: MD5_A, size: 1 });
  drive.seedFile('seed-k-dbf', 'link.dbf', folder, { md5: MD5_B, size: 1 });
  drive.seedFile('seed-k-old', ksl(MD5_B, MD5_B), folder, { bytes: new Uint8Array([7]) }); // 옛 원본으로 만든 것
  const good = ksl(MD5_A, MD5_B);
  const sessions = (tok: string, f: Record<string, unknown>) =>
    call(handler, tok, { action: 'asset_sessions', city_id: city, files: [{ kind: 'link_compact', size: 10, md5: MD5_A, ...f }] });

  const sv = await surveyorToken(pg, e, '조사원K');
  assert.equal((await sessions(sv, { name: good })).status, 403);
  for (const name of ['links.ksl', good.replace('v2', 'v3'), ksl('A'.repeat(32), MD5_B), `${good}.shp`, 'link.shp']) {
    assert.equal((await sessions(adminToken, { name })).status, 400, name);
  }
  assert.equal((await sessions(adminToken, { name: good, size: 32 * 1024 * 1024 + 1 })).status, 413);
  assert.equal(drive.files.get('seed-k-old')!.trashed, false); // 거절된 요청은 아무것도 안 지운다

  const res = await sessions(adminToken, { name: good });
  assert.equal(res.status, 200);
  const [r] = ((await res.json()) as { results: { name: string; url?: string }[] }).results;
  assert.equal(r.name, good);
  assert.ok(r.url);
  assert.equal(drive.files.get('seed-k-old')!.trashed, true); // 영구 삭제가 아니라 휴지통
  const tree = await storage.listTree(folder);
  assert.deepEqual([...tree.keys()].sort(), ['link.dbf', 'link.shp', good]); // 같은 폴더(원본 옆), 원본은 그대로
});

test('link_compact 리뷰 I2: 지금 원본 쌍과 안 맞는 이름(늦게 끝난 옛 원본의 것)은 409, 새 경량을 안 지운다', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시I');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(networkDir('시I'));
  drive.seedFile('seed-i-shp', 'link.shp', folder, { md5: MD5_A, size: 1 });
  drive.seedFile('seed-i-dbf', 'link.dbf', folder, { md5: MD5_A, size: 1 });
  drive.seedFile('seed-i-new', ksl(MD5_A, MD5_A), folder, { bytes: new Uint8Array([1]) }); // 새 원본으로 만든 것(이미 있음)
  for (const name of [ksl(MD5_B, MD5_A), ksl(MD5_A, MD5_B)]) {
    const res = await call(handler, adminToken, { action: 'asset_sessions', city_id: city, files: [{ kind: 'link_compact', name, size: 10, md5: MD5_A }] });
    assert.equal(res.status, 409, name);
    assert.equal(((await res.json()) as { error: string }).error, 'stale_compact');
  }
  assert.equal(drive.files.get('seed-i-new')!.trashed, false);
  assert.equal(((await (await call(handler, adminToken, { action: 'link_files', city_id: city })).json()) as { compact: { name: string } }).compact.name, ksl(MD5_A, MD5_A));
});

test('link_compact 리뷰 M2: 같은 이름 .ksl이 둘이면(관리자 둘 동시) 가장 최근 것만 남기고 나머지는 휴지통', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시D');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(networkDir('시D'));
  drive.seedFile('seed-d-shp', 'link.shp', folder, { md5: MD5_A, size: 1 });
  drive.seedFile('seed-d-dbf', 'link.dbf', folder, { md5: MD5_B, size: 1 });
  const good = ksl(MD5_A, MD5_B);
  drive.seedFile('seed-d-1', good, folder, { bytes: new Uint8Array([1]) });
  drive.seedFile('seed-d-2', good, folder, { bytes: new Uint8Array([2]) });
  drive.seedFile('seed-d-x', ksl(MD5_B, MD5_B), folder, { bytes: new Uint8Array([3]) });
  drive.files.get('seed-d-1')!.createdTime = '2026-11-01T00:00:00Z';
  drive.files.get('seed-d-2')!.createdTime = '2026-11-02T00:00:00Z';
  const md5 = drive.files.get('seed-d-2')!.md5!;
  const res = await call(handler, adminToken, { action: 'asset_sessions', city_id: city, files: [{ kind: 'link_compact', name: good, size: 1, md5 }] });
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as { results: unknown[] }).results, [{ name: good, skip: true }]); // 남긴 최근 것이 같은 내용
  assert.deepEqual(['seed-d-1', 'seed-d-2', 'seed-d-x'].map((id) => drive.files.get(id)!.trashed), [true, false, true]);
});

test('link_files: compact = 지금 SHP·DBF 쌍의 md5로 만든 .ksl만(없음·낡음·DBF만 바뀜·자리표시 → null), asset_get으로 받는다', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시C');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(networkDir('시C'));
  const shp = new Uint8Array([1, 2, 3]), dbf = new Uint8Array([4, 5]);
  drive.seedFile('seed-c-shp', 'Link.shp', folder, { bytes: shp });
  drive.seedFile('seed-c-dbf', 'Link.dbf', folder, { bytes: dbf });
  const sv = await surveyorToken(pg, e, '조사원C');
  const list = async () => (await (await call(handler, sv, { action: 'link_files', city_id: city })).json()) as {
    files: { name: string; md5: string }[];
    compact: { name: string; md5: string; size: number } | null;
  };

  const first = await list();
  assert.equal(first.compact, null); // 아직 없음
  const md5 = (n: string) => first.files.find((f) => f.name === n)!.md5;
  const good = ksl(md5('Link.shp'), md5('Link.dbf'));

  drive.seedFile('seed-c-stale', ksl(md5('Link.shp'), MD5_B), folder, { bytes: new Uint8Array([8]) }); // DBF만 바뀐 뒤의 옛 것
  assert.equal((await list()).compact, null);
  drive.seedFile('seed-c-ph', good, folder, { size: 10 }); // 올리는 중(자리표시, md5 없음)
  assert.equal((await list()).compact, null);
  drive.files.delete('seed-c-ph');
  const body = new Uint8Array([0x1f, 0x8b, 9, 9]);
  drive.seedFile('seed-c-good', good, folder, { bytes: body });
  const now = await list();
  assert.equal(now.compact?.name, good);
  assert.equal(now.compact?.size, body.length);
  assert.deepEqual(now.files.map((f) => f.name).sort(), ['Link.dbf', 'Link.shp']); // files엔 .ksl 없음(원본만)
  const got = await call(handler, sv, { action: 'asset_get', city_id: city, kind: 'link', name: good });
  assert.equal(got.status, 200);
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), body);

  drive.files.delete('seed-c-shp'); // 원본 SHP가 바뀜(새 md5)
  drive.seedFile('seed-c-shp2', 'Link.shp', folder, { bytes: new Uint8Array([3, 2, 1]) });
  assert.equal((await list()).compact, null);
});

// ---- 29차: link_compact_status · link_files는 폴더 바로 밑만 ----
test('link_compact_status: 원본 없음 → no_links, 경량 없음 → none, 원본과 안 맞음 → stale, 맞음 → fresh(크기·날짜); 조사자 403', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시S');
  const status = async (tok = adminToken) => {
    const res = await call(handler, tok, { action: 'link_compact_status', city_id: city });
    return { code: res.status, body: (await res.json()) as { state: string; name?: string; size?: number; modified?: string | null } };
  };
  assert.deepEqual((await status()).body, { state: 'no_links' }); // 폴더도 없음
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(networkDir('시S'));
  drive.seedFile('seed-s-shp', 'LINK.shp', folder, { bytes: new Uint8Array([1, 2]) });
  assert.deepEqual((await status()).body, { state: 'no_links' }); // DBF 짝 없음
  drive.seedFile('seed-s-dbf', 'LINK.DBF', folder, { bytes: new Uint8Array([3]) });
  assert.deepEqual((await status()).body, { state: 'none' });
  const md5 = (id: string) => drive.files.get(id)!.md5!;
  drive.seedFile('seed-s-old', ksl(md5('seed-s-shp'), MD5_B), folder, { bytes: new Uint8Array([7]) });
  const stale = (await status()).body;
  assert.equal(stale.state, 'stale');
  assert.equal(stale.name, ksl(md5('seed-s-shp'), MD5_B));
  drive.seedFile('seed-s-ph', ksl(md5('seed-s-shp'), md5('seed-s-dbf')), folder, { size: 9 }); // 올리는 중 — 없는 것으로
  assert.equal((await status()).body.state, 'stale');
  drive.files.delete('seed-s-ph');
  drive.seedFile('seed-s-good', ksl(md5('seed-s-shp'), md5('seed-s-dbf')), folder, { bytes: new Uint8Array([9, 9, 9]) });
  const fresh = (await status()).body;
  assert.equal(fresh.state, 'fresh');
  assert.equal(fresh.size, 3);
  assert.equal(typeof fresh.modified, 'string');
  const sv = await surveyorToken(pg, e, '조사원S');
  assert.equal((await status(sv)).code, 403);
});

test('45차: v1 경량 파일은 그대로 쓰되 상태는 old, v1·v2가 둘 다 원본과 맞으면 link_files·상태 모두 v2', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시V');
  const folder = await makeDriveStorage(e, drive.fetch, quiet).ensurePath(networkDir('시V'));
  drive.seedFile('seed-v-shp', 'link.shp', folder, { bytes: new Uint8Array([1]) });
  drive.seedFile('seed-v-dbf', 'link.dbf', folder, { bytes: new Uint8Array([2]) });
  const [s5, d5] = [drive.files.get('seed-v-shp')!.md5!, drive.files.get('seed-v-dbf')!.md5!];
  drive.seedFile('seed-v-1', ksl(s5, d5, 1), folder, { bytes: new Uint8Array([7]) });
  const get = async (action: string) => (await (await call(handler, adminToken, { action, city_id: city })).json()) as { state?: string; name?: string; compact?: { name: string } };
  assert.equal((await get('link_files')).compact?.name, ksl(s5, d5, 1));
  assert.deepEqual([(await get('link_compact_status')).state, (await get('link_compact_status')).name], ['old', ksl(s5, d5, 1)]);
  drive.seedFile('seed-v-2', ksl(s5, d5), folder, { bytes: new Uint8Array([8]) });
  assert.equal((await get('link_files')).compact?.name, ksl(s5, d5));
  assert.equal((await get('link_compact_status')).state, 'fresh');
});

test('link_files: 폴더 바로 밑만 본다(KSA 하위 폴더 목록을 안 부른다) — 같은 결과', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시K');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(networkDir('시K'));
  const ksa = await storage.ensurePath(networkKsaDir('시K'));
  drive.seedFile('seed-k-shp', 'link.shp', folder, { bytes: new Uint8Array([1]) });
  drive.seedFile('seed-k-dbf', 'link.dbf', folder, { bytes: new Uint8Array([2]) });
  drive.seedFile('seed-k-ksa', 'LINK.dbf', ksa, { bytes: new Uint8Array([3]) });
  drive.calls.length = 0;
  const res = await call(handler, adminToken, { action: 'link_files', city_id: city });
  const body = (await res.json()) as { files: { name: string }[] };
  assert.deepEqual(body.files.map((f) => f.name).sort(), ['link.dbf', 'link.shp']);
  const lists = drive.calls.filter((c) => decodeURIComponent(c.url).includes(`'${ksa}' in parents`));
  assert.deepEqual(lists, []);
});

test('리뷰 M8: link_compact_status는 link_files와 같은 고르기 — 먼저 만든 같은 이름이 자리표시면 "있음"이 아니다', async (t) => {
  const { handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시P');
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(networkDir('시P'));
  drive.seedFile('seed-p-shp', 'link.shp', folder, { bytes: new Uint8Array([1]) });
  drive.seedFile('seed-p-dbf', 'link.dbf', folder, { bytes: new Uint8Array([2]) });
  const good = ksl(drive.files.get('seed-p-shp')!.md5!, drive.files.get('seed-p-dbf')!.md5!);
  drive.seedFile('seed-p-ph', good, folder, { size: 9 }); // 먼저 만든 자리표시(끊긴 업로드)
  drive.seedFile('seed-p-ok', good, folder, { bytes: new Uint8Array([7, 7]) }); // 나중에 다 올라간 쌍둥이
  drive.files.get('seed-p-ph')!.createdTime = '2026-11-01T00:00:00Z';
  drive.files.get('seed-p-ok')!.createdTime = '2026-11-02T00:00:00Z';
  const lf = (await (await call(handler, adminToken, { action: 'link_files', city_id: city })).json()) as { compact: unknown };
  assert.equal(lf.compact, null); // 지도는 원본을 쓴다
  const st = (await (await call(handler, adminToken, { action: 'link_compact_status', city_id: city })).json()) as { state: string };
  assert.notEqual(st.state, 'fresh');
});

// ---- 33차: import_files — 가져오기 대화상자 항목마다 "지금 Drive에 있음 (이름, 날짜)" ----
test('import_files: 종류마다 개수·대표 이름·날짜, 없으면 null, 자리표시·KSA 아닌 이름은 안 셈; 조사자 403', async (t) => {
  const { pg, handler, adminToken, drive, env: e } = await fullSetup(t);
  const city = await createCity(handler, adminToken, '시I');
  const get = async (tok = adminToken) => {
    const res = await call(handler, tok, { action: 'import_files', city_id: city });
    return { code: res.status, body: (await res.json()) as Record<string, { count: number; shp: number; name: string | null; modified: string | null } | null> };
  };
  const empty = (await get()).body;
  assert.deepEqual(Object.keys(empty).sort(), ['boundary', 'boundary_main', 'boundary_main_txt', 'boundary_txt', 'network', 'network_ksa']);
  assert.ok(Object.values(empty).every((v) => v === null));
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const bnd = await storage.ensurePath(boundaryDir('시I'));
  const txt = await storage.ensurePath([...boundaryDir('시I'), 'txt']);
  const net = await storage.ensurePath(networkDir('시I'));
  const ksa = await storage.ensurePath(networkKsaDir('시I'));
  const b = (n: number) => ({ bytes: new Uint8Array([n]) });
  drive.seedFile('i-b1', 'bnd.shp', bnd, b(1));
  drive.seedFile('i-b2', 'bnd.dbf', bnd, b(2));
  drive.seedFile('i-t1', 'A.txt', txt, b(3));
  drive.seedFile('i-t2', 'B.txt', txt, b(4));
  drive.seedFile('i-t3', 'C.txt', txt, { size: 5 }); // 올리는 중 — 안 셈
  drive.seedFile('i-n0', 'aaa.shp', net, b(5));
  drive.seedFile('i-n1', 'link.shp', net, b(6));
  drive.seedFile('i-n2', 'link.dbf', net, b(7));
  drive.seedFile('i-k1', '_link.dat', ksa, b(8));
  drive.seedFile('i-k2', 'other.dat', ksa, b(9)); // KSA 이름 아님
  drive.seedFile('i-b3', 'new.shp', bnd, b(10)); // 리뷰 M4: 나중에 올린 다른 SHP — 이름과 날짜가 같은 파일 것이어야
  drive.files.get('i-b1')!.modifiedTime = '2026-11-01T00:00:00.000Z';
  drive.files.get('i-b2')!.modifiedTime = '2026-11-09T00:00:00.000Z'; // .dbf 날짜는 대표 날짜가 아님
  drive.files.get('i-b3')!.modifiedTime = '2026-11-05T00:00:00.000Z';
  drive.files.get('i-t2')!.modifiedTime = '2026-11-07T01:00:00.000Z';
  drive.files.get('i-t1')!.modifiedTime = '2026-11-01T01:00:00.000Z';
  const r = (await get()).body;
  assert.deepEqual(r.boundary, { count: 3, shp: 2, name: 'new.shp', modified: '2026-11-05T00:00:00.000Z' });
  assert.deepEqual(r.boundary_txt, { count: 2, shp: 0, name: null, modified: '2026-11-07T01:00:00.000Z' });
  assert.deepEqual(r.network && [r.network.count, r.network.shp, r.network.name], [3, 2, 'link.shp']); // 지도처럼 link 든 이름, 44차 shp = 묶음 수
  assert.equal(typeof r.network?.modified, 'string');
  assert.deepEqual(r.network_ksa && [r.network_ksa.count, r.network_ksa.name], [1, null]);
  assert.equal(r.boundary_main, null);
  const sv = await surveyorToken(pg, e, '조사원I');
  assert.equal((await get(sv)).code, 403);
});
