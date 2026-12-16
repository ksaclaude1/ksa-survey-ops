// 14차 fix 1 (F1b): [설정] → Drive 폴더 — 다섯 폴더가 지금 어디 있는지 + 시스템 폴더 만들기(관리자만, 이미 있으면 그대로).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { ROOT, SYSTEM_DIR } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const NOW = new Date('2026-11-05T00:00:00Z');
type Handler = (req: Request) => Promise<Response>;

async function setup(t: TestContext) {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, () => {});
  const admin = await tokenFor(e, '배준호', eAdmin);
  await call(handler, admin, { action: 'me' });
  return { handler, admin, surveyor: await tokenFor(e, '조사자', eSurveyor), drive };
}

function call(handler: Handler, token: string, body: unknown): Promise<Response> {
  return handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
}
const json = async (r: Response) => (assert.equal(r.status, 200), r.json());

test('drive_folders: admin only; shows where each folder is and warns about duplicates', async (t) => {
  const { handler, admin, surveyor, drive } = await setup(t);
  assert.equal((await call(handler, surveyor, { action: 'drive_folders' })).status, 403);
  assert.equal((await call(handler, surveyor, { action: 'drive_folders_make_system' })).status, 403);

  assert.deepEqual(await json(await call(handler, admin, { action: 'drive_folders' })), { root: false, systems: 0, folders: [
    { name: '계산용', place: 'none', count: 0 }, { name: '결과', place: 'none', count: 0 }, { name: '조사구역_바운더리', place: 'none', count: 0 },
    { name: '네트워크_링크', place: 'none', count: 0 }, { name: '설치', place: 'none', count: 0 }] });

  drive.seedFolder('r', ROOT, 'root');
  drive.seedFolder('s1', SYSTEM_DIR, 'r', '2026-01-01T00:00:00Z');
  drive.seedFolder('s2', SYSTEM_DIR, 'r', '2026-01-02T00:00:00Z');
  drive.seedFolder('calc', '계산용', 's2');
  drive.seedFolder('res', '결과', 'r');
  drive.seedFolder('res2', '결과', 's1');
  drive.seedFolder('inst', '설치', 'hand-made');
  const got = await json(await call(handler, admin, { action: 'drive_folders' }));
  assert.deepEqual(got, { root: true, systems: 2, folders: [
    { name: '계산용', place: 'system', count: 1 }, { name: '결과', place: 'system', count: 2 }, { name: '조사구역_바운더리', place: 'none', count: 0 },
    { name: '네트워크_링크', place: 'none', count: 0 }, { name: '설치', place: 'elsewhere', count: 1 }] });
});

test('drive_folders_make_system: creates 시스템 once under KSA_조사관리, then it is a no-op', async (t) => {
  const { handler, admin, drive } = await setup(t);
  drive.seedFolder('r', ROOT, 'root');
  drive.seedFolder('old-calc', '계산용', 'r');
  const first = await json(await call(handler, admin, { action: 'drive_folders_make_system' }));
  assert.equal(first.systems, 1);
  assert.equal(first.folders[0].place, 'old'); // 옛 계산용은 그대로(옮기는 건 사람이)
  await json(await call(handler, admin, { action: 'drive_folders_make_system' }));
  const sys = [...drive.files.values()].filter((f) => f.name === SYSTEM_DIR);
  assert.equal(sys.length, 1);
  assert.equal(sys[0].parent, 'r');
});

test('drive_folders: a city folder named 결과 is not counted or shown as 다른 곳', async (t) => {
  const { handler, admin, drive } = await setup(t);
  drive.seedFolder('r', ROOT, 'root');
  drive.seedFolder('s1', SYSTEM_DIR, 'r');
  drive.seedFolder('res', '결과', 's1');
  drive.seedFolder('bnd', '조사구역_바운더리', 's1');
  drive.seedFolder('city', '결과', 'bnd'); // 도시 이름이 '결과'
  drive.seedFolder('city2', '설치', 'bnd');
  const got = await json(await call(handler, admin, { action: 'drive_folders' }));
  assert.deepEqual(got.folders.find((f: { name: string }) => f.name === '결과'), { name: '결과', place: 'system', count: 1 });
  assert.deepEqual(got.folders.find((f: { name: string }) => f.name === '설치'), { name: '설치', place: 'none', count: 0 });
});

test('drive_folders_make_system: refused (409) when KSA_조사관리 is not visible — no new root folder in My Drive', async (t) => {
  const { handler, admin, drive } = await setup(t);
  const before = drive.files.size;
  assert.equal((await call(handler, admin, { action: 'drive_folders_make_system' })).status, 409);
  assert.equal(drive.files.size, before);
});
