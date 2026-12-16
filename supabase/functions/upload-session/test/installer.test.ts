// 9차 업로더 설치: asset_sessions kind 'installer'(관리자만, 설치 폴더, 교체 땐 옛 리비전 보관) → asset_chunk로 올리고,
// installer_info·installer_get은 로그인한 누구나(50 MB 상한, attachment).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makeDriveStorage } from '../drive.ts';
import { installerDir } from '../paths.ts';
import { MAX_INSTALLER_BYTES } from '../actions/assets.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-05T00:00:00Z');
type Handler = (req: Request) => Promise<Response>;

async function setup(t: TestContext): Promise<{ handler: Handler; admin: string; surveyor: string; drive: FakeDrive; e: Env }> {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const admin = await tokenFor(e, '배준호', eAdmin);
  await call(handler, admin, { action: 'me' }); // users 표 채우기
  return { handler, admin, surveyor: await tokenFor(e, '조사자', eSurveyor), drive, e };
}

function call(handler: Handler, token: string, body: unknown): Promise<Response> {
  return handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
}

function chunk(handler: Handler, token: string, url: string, bytes: Uint8Array<ArrayBuffer>): Promise<Response> {
  return handler(
    new Request('https://x.test/', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Action': 'asset_chunk',
        'X-Upload-Url': url,
        'X-Chunk-Start': '0',
        'X-Total-Size': String(bytes.length),
      },
      body: bytes,
    }),
  );
}

const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');
const exe = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 0xff);

/** 관리자 화면과 같은 길: asset_sessions(installer) → 조각 하나로 끝까지 → 같은 목록으로 다시 물어 skip(R21). */
async function upload(handler: Handler, token: string, files: { name: string; bytes: Uint8Array<ArrayBuffer> }[]): Promise<void> {
  const descs = files.map((f) => ({ kind: 'installer', name: f.name, size: f.bytes.length, md5: md5(f.bytes) }));
  const res = await call(handler, token, { action: 'asset_sessions', files: descs });
  assert.equal(res.status, 200);
  const { results } = (await res.json()) as { results: { url?: string; skip?: true }[] };
  for (const [i, r] of results.entries()) {
    if (r.url) assert.equal((await chunk(handler, token, r.url, files[i].bytes)).status, 200);
  }
  const again = (await (await call(handler, token, { action: 'asset_sessions', files: descs })).json()) as { results: { skip?: true }[] };
  assert.ok(again.results.every((r) => r.skip === true));
}

test('installer_upload_admin_only: 조사자는 403, 관리자는 KSA_조사관리/설치/ 에 올린다(도시 id 없이)', async (t) => {
  const { handler, admin, surveyor, drive, e } = await setup(t);
  const desc = { kind: 'installer', name: 'KSA_Uploader.exe', size: 10, md5: 'a'.repeat(32) };
  assert.equal((await call(handler, surveyor, { action: 'asset_sessions', files: [desc] })).status, 403);

  const bytes = exe(1000);
  await upload(handler, admin, [{ name: 'ksa_uploader.EXE', bytes }]); // 이름은 대소문자 무시, Drive엔 정해진 모양 그대로
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.findPath(installerDir());
  assert.equal((await storage.findFile(folder!, 'KSA_Uploader.exe'))?.md5, md5(bytes));
});

test('installer_upload_rejects: 다른 이름·도시 kind와 섞기·50 MB 초과', async (t) => {
  const { handler, admin } = await setup(t);
  const ok = { kind: 'installer', name: 'KSA_Uploader.exe', size: 10, md5: 'a'.repeat(32) };
  const bad = async (files: unknown[], status = 400) => assert.equal((await call(handler, admin, { action: 'asset_sessions', files })).status, status);
  await bad([{ ...ok, name: 'other.exe' }]);
  await bad([{ ...ok, name: 'KSA_Uploader.zip' }]);
  await bad([ok, { kind: 'boundary', name: 'b.shp', size: 10, md5: 'b'.repeat(32) }]);
  await bad([{ ...ok, size: MAX_INSTALLER_BYTES + 1 }], 413);
});

test('installer_replace_keeps_old_revision: 다른 exe로 바꾸면 옛 head 리비전을 keepForever', async (t) => {
  const { handler, admin, drive, e } = await setup(t);
  const v1 = exe(500, 1);
  await upload(handler, admin, [{ name: 'KSA_Uploader.exe', bytes: v1 }]);
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const id = (await storage.findFile((await storage.findPath(installerDir()))!, 'KSA_Uploader.exe'))!.id;
  assert.deepEqual(drive.keptRevisions, []);

  await upload(handler, admin, [{ name: 'KSA_Uploader.exe', bytes: exe(600, 2) }]);
  assert.deepEqual(drive.keptRevisions, [`${id}/r-${md5(v1)}`]);
});

test('installer_info_and_get: 없으면 null·404, 올리면 조사자도 정보·바이트를 받는다', async (t) => {
  const { handler, admin, surveyor } = await setup(t);
  assert.equal(await (await call(handler, surveyor, { action: 'installer_info' })).json(), null);
  assert.equal((await call(handler, surveyor, { action: 'installer_get' })).status, 404);

  const bytes = exe(2000);
  const hash = 'AB'.repeat(32);
  await upload(handler, admin, [
    { name: 'KSA_Uploader.exe', bytes },
    { name: 'KSA_Uploader.exe.sha256', bytes: new TextEncoder().encode(`${hash}\r\npython=3.12 pyinstaller=6\r\n`) },
  ]);

  const info = (await (await call(handler, surveyor, { action: 'installer_info' })).json()) as Record<string, unknown>;
  assert.equal(info.name, 'KSA_Uploader.exe');
  assert.equal(info.size, 2000);
  assert.equal(info.sha256, hash.toLowerCase());
  assert.equal(typeof info.modified, 'string');

  const res = await call(handler, surveyor, { action: 'installer_get' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Disposition'), 'attachment; filename="KSA_Uploader.exe"');
  assert.equal(res.headers.get('Content-Length'), '2000');
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
});

test('installer_info_without_sha: .sha256이 없으면 sha256 칸 없이', async (t) => {
  const { handler, admin, surveyor } = await setup(t);
  await upload(handler, admin, [{ name: 'KSA_Uploader.exe', bytes: exe(100) }]);
  const info = (await (await call(handler, surveyor, { action: 'installer_info' })).json()) as Record<string, unknown>;
  assert.equal(info.size, 100);
  assert.equal('sha256' in info, false);
});

test('installer_get_cap: Drive의 exe가 50 MB를 넘으면 413(흘려보내지 않음)', async (t) => {
  const { handler, surveyor, drive, e } = await setup(t);
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const folder = await storage.ensurePath(installerDir());
  drive.seedFile('big-exe', 'KSA_Uploader.exe', folder, { md5: 'c'.repeat(32), size: MAX_INSTALLER_BYTES + 1 });
  assert.equal((await call(handler, surveyor, { action: 'installer_get' })).status, 413);
});

test('installer_needs_login: 토큰 없이는 401', async (t) => {
  const { handler } = await setup(t);
  for (const action of ['installer_info', 'installer_get']) {
    const res = await handler(new Request('https://x.test/', { method: 'POST', body: JSON.stringify({ action }) }));
    assert.equal(res.status, 401);
  }
});

test('installer_info_stale_sha: .sha256이 exe보다 오래됐으면 sha256 없이(exe만 바뀐 중간·.sha256 실패)', async (t) => {
  const { handler, admin, surveyor } = await setup(t);
  const sha = new TextEncoder().encode(`${'ab'.repeat(32)}\r\n`);
  await upload(handler, admin, [{ name: 'KSA_Uploader.exe.sha256', bytes: sha }]);
  await new Promise((r) => setTimeout(r, 5)); // modifiedTime이 ms 단위 — 확실히 뒤로
  await upload(handler, admin, [{ name: 'KSA_Uploader.exe', bytes: exe(100) }]);
  const info = (await (await call(handler, surveyor, { action: 'installer_info' })).json()) as Record<string, unknown>;
  assert.equal(info.size, 100);
  assert.equal('sha256' in info, false);
});

// 43차: 설치된 업로더가 스스로 새 버전으로 바꾼다 — 버전은 .sha256의 'version=NN' 줄(build_exe.ps1이 쓴다). 없으면 칸 없이(옛 빌드).
test('installer_info_version: .sha256의 version= 줄을 version으로, 없으면 칸 없이', async (t) => {
  const { handler, admin, surveyor } = await setup(t);
  const hash = 'cd'.repeat(32);
  await upload(handler, admin, [
    { name: 'KSA_Uploader.exe', bytes: exe(300) },
    { name: 'KSA_Uploader.exe.sha256', bytes: new TextEncoder().encode(`${hash}\r\npython=3.12 pyinstaller=6\r\nversion=20\r\n`) },
  ]);
  const info = (await (await call(handler, surveyor, { action: 'installer_info' })).json()) as Record<string, unknown>;
  assert.equal(info.sha256, hash);
  assert.equal(info.version, '20');
  await upload(handler, admin, [{ name: 'KSA_Uploader.exe.sha256', bytes: new TextEncoder().encode(`${hash}\r\n`) }]);
  const old = (await (await call(handler, surveyor, { action: 'installer_info' })).json()) as Record<string, unknown>;
  assert.equal('version' in old, false);
});

// 55차: exe 이름에 판 번호(KSA_Uploader_v23.exe) — 올린 이름 그대로 두고 내주며, 다 올라가면 다른 이름의 옛 exe·.sha256은 휴지통.
const shaText = (bytes: Uint8Array, version?: number) =>
  new TextEncoder().encode(`${createHash('sha256').update(bytes).digest('hex')}\r\npython=3.12 pyinstaller=6\r\n${version ? `version=${version}\r\n` : ''}`);
const info = async (handler: Handler, token: string) => (await (await call(handler, token, { action: 'installer_info' })).json()) as Record<string, unknown>;

test('b55_installer_versioned_name: KSA_Uploader_vNN.exe(+ .sha256)를 받아 그 이름으로 내준다', async (t) => {
  const { handler, admin, surveyor } = await setup(t);
  const bytes = exe(700, 3);
  await upload(handler, admin, [{ name: 'ksa_uploader_V23.EXE', bytes }, { name: 'KSA_Uploader_v23.exe.sha256', bytes: shaText(bytes, 23) }]);
  const got = await info(handler, surveyor);
  assert.equal(got.name, 'KSA_Uploader_v23.exe'); // 대소문자는 정해진 모양으로
  assert.equal(got.version, '23');
  const res = await call(handler, surveyor, { action: 'installer_get' });
  assert.equal(res.headers.get('Content-Disposition'), 'attachment; filename="KSA_Uploader_v23.exe"');
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
});

test('b55_installer_name_rejects: 판 번호 모양이 틀리면 400', async (t) => {
  const { handler, admin } = await setup(t);
  const ok = { kind: 'installer', size: 10, md5: 'a'.repeat(32) };
  for (const name of ['KSA_Uploader_v023.exe', 'KSA_Uploader_v.exe', 'KSA_Uploader_vx.exe', 'KSA_Uploader_v1234567.exe', 'KSA_Uploader_v23.zip', 'KSA_Uploader-v23.exe', 'x_KSA_Uploader_v23.exe']) {
    assert.equal((await call(handler, admin, { action: 'asset_sessions', files: [{ ...ok, name }] })).status, 400, name);
  }
});

test('b55_installer_version_mismatch: 이름의 판과 .sha256 version= 줄이 다르면 version 없이(스스로 바꾸지 않음)', async (t) => {
  const { handler, admin, surveyor } = await setup(t);
  const bytes = exe(400, 4);
  await upload(handler, admin, [{ name: 'KSA_Uploader_v24.exe', bytes }, { name: 'KSA_Uploader_v24.exe.sha256', bytes: shaText(bytes, 23) }]);
  const got = await info(handler, surveyor);
  assert.equal(got.name, 'KSA_Uploader_v24.exe');
  assert.equal(typeof got.sha256, 'string');
  assert.equal('version' in got, false);
});

test('b55_installer_keeps_only_latest: 새 이름 exe가 다 올라가면 옛 exe·.sha256은 휴지통, 올리는 동안은 옛 것을 내준다', async (t) => {
  const { handler, admin, surveyor, drive, e } = await setup(t);
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  const live = async () => (await storage.listFiles((await storage.findPath(installerDir()))!)).map((f) => f.name).sort();
  const v22 = exe(500, 5);
  await upload(handler, admin, [{ name: 'KSA_Uploader.exe', bytes: v22 }, { name: 'KSA_Uploader.exe.sha256', bytes: shaText(v22, 22) }]);
  // 새 판 자리만 잡고(조각 전) — 아직 옛 것
  const v23 = exe(600, 6);
  const descs = [{ name: 'KSA_Uploader_v23.exe', bytes: v23 }, { name: 'KSA_Uploader_v23.exe.sha256', bytes: shaText(v23, 23) }]
    .map((f) => ({ kind: 'installer', name: f.name, size: f.bytes.length, md5: md5(f.bytes) }));
  assert.equal((await call(handler, admin, { action: 'asset_sessions', files: descs })).status, 200);
  assert.equal((await info(handler, surveyor)).name, 'KSA_Uploader.exe');
  assert.deepEqual(await live(), ['KSA_Uploader.exe', 'KSA_Uploader.exe.sha256', 'KSA_Uploader_v23.exe', 'KSA_Uploader_v23.exe.sha256']);
  // 끝까지 올리고 확인(R21) → 옛 이름은 휴지통, 새 것만
  await upload(handler, admin, [{ name: 'KSA_Uploader_v23.exe', bytes: v23 }, { name: 'KSA_Uploader_v23.exe.sha256', bytes: shaText(v23, 23) }]);
  assert.deepEqual(await live(), ['KSA_Uploader_v23.exe', 'KSA_Uploader_v23.exe.sha256']);
  const got = await info(handler, surveyor);
  assert.deepEqual([got.name, got.version], ['KSA_Uploader_v23.exe', '23']);
  // 옛 이름으로 되돌려 올려도 마지막에 올린 것 하나만
  await upload(handler, admin, [{ name: 'KSA_Uploader.exe', bytes: v22 }]);
  assert.deepEqual(await live(), ['KSA_Uploader.exe']);
  assert.equal((await info(handler, surveyor)).name, 'KSA_Uploader.exe');
});

test('b55_installer_sha_only_upload_trashes_nothing: .sha256만 다시 올리면 exe는 그대로', async (t) => {
  const { handler, admin, surveyor } = await setup(t);
  const bytes = exe(300, 7);
  await upload(handler, admin, [{ name: 'KSA_Uploader_v23.exe', bytes }]);
  await upload(handler, admin, [{ name: 'KSA_Uploader_v23.exe.sha256', bytes: shaText(bytes, 23) }]);
  const got = await info(handler, surveyor);
  assert.deepEqual([got.name, got.version], ['KSA_Uploader_v23.exe', '23']);
});
