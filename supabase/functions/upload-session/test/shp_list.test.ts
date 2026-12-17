// 169차 shp_list(관리 페이지 [조사 SHP 내려받기]): 관리자만, Drive 조사DB/shp/YYYYMMDD 밑 하위 폴더 그대로 → YYYYMMDD_SHP/…,
// 빈 날짜, .shp 짝(.shx·.dbf) 빠짐 = incomplete, 자리표시는 placeholders.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makeDriveStorage } from '../drive.ts';
import { shpDayDir } from '../paths.ts';
import { shpIncomplete } from '../actions/download.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-28T00:00:00Z');
const DAY = '20261127';
const MD5 = 'a'.repeat(32);

async function setup(t: TestContext) {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const admin = await tokenFor(e, '배준호', eAdmin);
  const surveyor = await tokenFor(e, '조사자', eSurveyor);
  const call = (token: string, body: unknown) =>
    handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
  await call(admin, { action: 'me' });
  let n = 0;
  const seed = async (rel: string, opts: { md5?: string; size?: number } = { md5: MD5, size: 3 }) => {
    const parts = rel.split('/');
    const name = parts.pop()!;
    const folder = await makeDriveStorage(e, drive.fetch, quiet).ensurePath([...shpDayDir(DAY), ...parts]);
    drive.seedFile(`shp-${++n}`, name, folder, opts);
  };
  return { call, admin, surveyor, seed, drive };
}

test('shpIncomplete: .shp마다 같은 이름 .shx·.dbf(대소문자 무시)가 있어야', () => {
  assert.deepEqual(shpIncomplete(['a/x.shp', 'a/x.SHX', 'a/x.dbf', 'b/y.shp', 'b/y.dbf', 'z.prj']), ['b/y']);
  assert.deepEqual(shpIncomplete([]), []);
});

test('shp_list: 조사자는 403', async (t) => {
  const { call, surveyor } = await setup(t);
  assert.equal((await call(surveyor, { action: 'shp_list', day: DAY })).status, 403);
});

test('shp_list: 하위 폴더 그대로 YYYYMMDD_SHP/… · 구성 파일 전부 · 토큰', async (t) => {
  const { call, admin, seed, drive } = await setup(t);
  for (const ext of ['shp', 'shx', 'dbf', 'prj', 'cpg']) await seed(`현장조사/link.${ext}`);
  const res = await call(admin, { action: 'shp_list', day: DAY });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.files.map((f: { path: string }) => f.path), ['cpg', 'dbf', 'prj', 'shp', 'shx'].map((x) => `${DAY}_SHP/현장조사/link.${x}`));
  assert.deepEqual(body.incomplete, []);
  assert.equal(body.placeholders, 0);
  assert.equal(body.access_token, drive.accessToken);
});

test('12-17 shp_list: YYYYMMDD_survey_Data.zip이 있으면 그것만, 폴더 없이', async (t) => {
  const { call, admin, seed } = await setup(t);
  await seed('a.shp'); // 옛 낱개가 남아 있어도
  await seed(`${DAY}_survey_Data.zip`, { md5: MD5, size: 9 });
  const body = await (await call(admin, { action: 'shp_list', day: DAY })).json();
  assert.deepEqual(body.files.map((f: { path: string; size: number }) => [f.path, f.size]), [[`${DAY}_survey_Data.zip`, 9]]);
  assert.deepEqual(body.incomplete, []);
});

test('shp_list: 빈 날짜 = 파일 없음, .shx 빠지면 incomplete', async (t) => {
  const { call, admin, seed } = await setup(t);
  let body = await (await call(admin, { action: 'shp_list', day: DAY })).json();
  assert.deepEqual(body.files, []);
  await seed('a.shp');
  await seed('a.dbf');
  body = await (await call(admin, { action: 'shp_list', day: DAY })).json();
  assert.deepEqual(body.incomplete, ['a']);
});
