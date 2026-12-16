// city_rename / city_delete (Task 25, 실제 PGlite + FakeDrive). 권한은 SQL에서 관리자만. 여기선 순서
// (Drive 충돌 확인 → SQL → Drive 이름 바꾸기 / SQL 삭제 → 휴지통), 실패 뒤 재시도, 지우는 범위를 본다.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makeDriveStorage, type Storage } from '../drive.ts';
import { boundaryDir, dbDir, networkDir } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-04T00:00:00Z');

async function fullSetup(t: TestContext): Promise<{
  pg: Pg;
  handler: (req: Request) => Promise<Response>;
  adminToken: string;
  surveyorToken: string;
  drive: FakeDrive;
  storage: Storage;
}> {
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
  await handler(request({ action: 'me' }, { Authorization: `Bearer ${surveyorToken}` }));
  return { pg, handler, adminToken, surveyorToken, drive, storage: makeDriveStorage(e, drive.fetch, quiet) };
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

async function cityNames(pg: Pg): Promise<string[]> {
  return ((await pg.query('select name from cities order by id')) as { name: string }[]).map((r) => r.name);
}

test('rename_ok_and_drive_folders_renamed: SQL 이름과 바운더리·링크 폴더가 함께 바뀐다(안의 txt 폴더도 따라감)', async (t) => {
  const { pg, handler, adminToken, storage } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');
  const boundaryId = await storage.findPath(boundaryDir('옛시'));

  const res = await call(handler, adminToken, { action: 'city_rename', city_id: cityId, name: '새시' });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: cityId, name: '새시', old_name: '옛시' });
  assert.deepEqual(await cityNames(pg), ['새시']);
  assert.equal(await storage.findPath(boundaryDir('새시')), boundaryId); // 같은 폴더, 이름만
  assert.ok(await storage.findPath([...boundaryDir('새시'), 'txt']));
  assert.ok(await storage.findPath(networkDir('새시')));
  assert.equal(await storage.findPath(boundaryDir('옛시')), null);
  assert.equal(await storage.findPath(networkDir('옛시')), null);

  const same = await call(handler, adminToken, { action: 'city_rename', city_id: cityId, name: '새시' });
  assert.equal(same.status, 200); // 같은 이름 = 아무것도 안 함
  assert.deepEqual(await same.json(), { id: cityId, name: '새시', old_name: '새시' });
});

test('rename_missing_drive_folder_is_skipped: 폴더가 없으면 건너뛴다', async (t) => {
  const { pg, handler, adminToken, drive, storage } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');
  drive.files.delete((await storage.findPath(networkDir('옛시')))!);

  const res = await call(handler, adminToken, { action: 'city_rename', city_id: cityId, name: '새시' });

  assert.equal(res.status, 200);
  assert.deepEqual(await cityNames(pg), ['새시']);
  assert.ok(await storage.findPath(boundaryDir('새시')));
  assert.equal(await storage.findPath(networkDir('새시')), null);
});

test('rename_conflict_409_before_any_change: 다른 도시 이름이거나 Drive에 새 이름 폴더가 있으면 409, 아무것도 안 바뀜', async (t) => {
  const { pg, handler, adminToken, storage } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');
  await createCity(handler, adminToken, '다른시');

  const taken = await call(handler, adminToken, { action: 'city_rename', city_id: cityId, name: '다른시' });
  assert.equal(taken.status, 409);
  assert.deepEqual(await taken.json(), { error: 'conflict' });

  // 지운 도시가 남긴 Drive 폴더(이름만 있고 SQL엔 없음) — 섞이지 않게 SQL을 바꾸기 전에 막는다.
  await storage.ensurePath(networkDir('남은시'));
  const leftover = await call(handler, adminToken, { action: 'city_rename', city_id: cityId, name: '남은시' });
  assert.equal(leftover.status, 409);
  assert.deepEqual(await leftover.json(), { error: 'conflict' });

  assert.deepEqual(await cityNames(pg), ['옛시', '다른시']);
  assert.ok(await storage.findPath(boundaryDir('옛시')));
  assert.ok(await storage.findPath(networkDir('옛시')));
});

test('rename_retry_after_drive_failure_idempotent: Drive 실패는 500 drive_rename_failed, 같은 요청 재시도로 마저 바뀐다', async (t) => {
  const { pg, handler, adminToken, drive, storage } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');
  drive.failRenames = true;

  const first = await call(handler, adminToken, { action: 'city_rename', city_id: cityId, name: '새시', old_name: '옛시' });
  assert.equal(first.status, 500);
  assert.deepEqual(await first.json(), { error: 'drive_rename_failed' });
  assert.deepEqual(await cityNames(pg), ['새시']); // SQL은 이미 바뀜
  assert.ok(await storage.findPath(boundaryDir('옛시')));

  drive.failRenames = false;
  const retry = await call(handler, adminToken, { action: 'city_rename', city_id: cityId, name: '새시', old_name: '옛시' });
  assert.equal(retry.status, 200);
  assert.ok(await storage.findPath(boundaryDir('새시')));
  assert.ok(await storage.findPath(networkDir('새시')));
  assert.equal(await storage.findPath(boundaryDir('옛시')), null);
  assert.equal(await storage.findPath(networkDir('옛시')), null);
});

test('rename_retry_old_name_of_live_city_is_ignored: old_name이 살아 있는 다른 도시 이름이면 그 폴더는 안 건드린다', async (t) => {
  const { handler, adminToken, storage } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');
  await createCity(handler, adminToken, '다른시');
  const otherBoundary = await storage.findPath(boundaryDir('다른시'));
  const otherNetwork = await storage.findPath(networkDir('다른시'));

  // 이 도시는 이미 '옛시'(no-op) — old_name으로 다른 도시 이름을 실어 보내도 그 도시 폴더를 가져오면 안 된다.
  const res = await call(handler, adminToken, { action: 'city_rename', city_id: cityId, name: '옛시', old_name: '다른시' });

  assert.equal(res.status, 200);
  assert.equal(await storage.findPath(boundaryDir('다른시')), otherBoundary);
  assert.equal(await storage.findPath(networkDir('다른시')), otherNetwork);
  assert.ok(await storage.findPath(boundaryDir('옛시')));

  // 이 도시 폴더가 없어도 마찬가지(예전엔 '양쪽 다 있으면 건너뜀'에 안 걸려 옮겨졌다).
  const lonelyId = await createCity(handler, adminToken, '빈시');
  for (const dir of [boundaryDir('빈시'), networkDir('빈시')]) {
    const id = await storage.findPath(dir);
    await storage.trash(id!);
  }
  const res2 = await call(handler, adminToken, { action: 'city_rename', city_id: lonelyId, name: '빈시', old_name: '다른시' });
  assert.equal(res2.status, 200);
  assert.equal(await storage.findPath(boundaryDir('다른시')), otherBoundary);
  assert.equal(await storage.findPath(networkDir('다른시')), otherNetwork);
  assert.equal(await storage.findPath(boundaryDir('빈시')), null);
});

test('surveyor_cannot_rename_or_delete (403)', async (t) => {
  const { pg, handler, adminToken, surveyorToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');

  const rename = await call(handler, surveyorToken, { action: 'city_rename', city_id: cityId, name: '새시' });
  assert.equal(rename.status, 403);
  const del = await call(handler, surveyorToken, { action: 'city_delete', city_id: cityId, confirm_name: '옛시', trash_drive: true });
  assert.equal(del.status, 403);
  assert.deepEqual(await cityNames(pg), ['옛시']);
});

test('rename_bad_name_400_and_unknown_city_404', async (t) => {
  const { handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');

  assert.equal((await call(handler, adminToken, { action: 'city_rename', city_id: cityId, name: 'a/b' })).status, 400);
  assert.equal((await call(handler, adminToken, { action: 'city_rename', city_id: cityId, name: '' })).status, 400);
  assert.equal((await call(handler, adminToken, { action: 'city_rename', city_id: 999, name: '새시' })).status, 404);
  assert.equal((await call(handler, adminToken, { action: 'city_delete', city_id: 999, confirm_name: '옛시', trash_drive: false })).status, 404);
});

test('delete_requires_exact_name (400): 이름이 다르면 아무것도 안 지운다(NFD는 NFC로 맞춰 같은 이름)', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');

  for (const confirm_name of ['옛 시', '옛', '', 7]) {
    const res = await call(handler, adminToken, { action: 'city_delete', city_id: cityId, confirm_name, trash_drive: false });
    assert.equal(res.status, 400, String(confirm_name));
  }
  assert.equal((await call(handler, adminToken, { action: 'city_delete', city_id: cityId, confirm_name: '옛시' })).status, 400); // trash_drive 빠짐
  assert.deepEqual(await cityNames(pg), ['옛시']);
  // 대조는 SQL 안에서(행 잠금 아래) — 이름 확인과 삭제 사이에 이름이 바뀌는 경합이 없다.
  await assert.rejects(() => pg.query(`select public.app_city_delete('배준호', $1, '다른이름')`, [cityId]), /bad_request/);
  assert.deepEqual(await cityNames(pg), ['옛시']);

  const nfd = await call(handler, adminToken, { action: 'city_delete', city_id: cityId, confirm_name: '옛시'.normalize('NFD'), trash_drive: false });
  assert.equal(nfd.status, 200);
});

async function seedCityData(pg: Pg, cityId: number): Promise<void> {
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, assignee) values ($1, 'B1', '[]', '조사자')`,
    [cityId],
  );
  await pg.query(`insert into daily_km (city_id, day, name, km, source) values ($1, '2026-11-03', '조사자', 3, '자동')`, [cityId]);
  await pg.query(`insert into assign_runs (city_id, actor, params, prev, items) values ($1, '배준호', '{}', '[]', '[]')`, [cityId]);
  await pg.query(`insert into submissions (day, name, state, rst_files) values ('2026-11-03', '조사자', '완료', 1)`);
}

test('delete_cascades_boundaries_daily_assign_runs + delete_keeps_submissions', async (t) => {
  const { pg, handler, adminToken } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');
  const otherId = await createCity(handler, adminToken, '다른시');
  await seedCityData(pg, cityId);
  await pg.query(`insert into boundaries (city_id, bid, polygon) values ($1, 'B1', '[]')`, [otherId]);

  const res = await call(handler, adminToken, { action: 'city_delete', city_id: cityId, confirm_name: '옛시', trash_drive: false });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { deleted: true, name: '옛시' });
  assert.deepEqual(await cityNames(pg), ['다른시']);
  for (const table of ['boundaries', 'daily_km', 'assign_runs']) {
    const rows = (await pg.query(`select count(*)::int as n from ${table} where city_id = $1`, [cityId])) as { n: number }[];
    assert.equal(rows[0].n, 0, table);
  }
  const other = (await pg.query('select count(*)::int as n from boundaries where city_id = $1', [otherId])) as { n: number }[];
  assert.equal(other[0].n, 1); // 다른 도시는 그대로
  const subs = (await pg.query('select count(*)::int as n from submissions')) as { n: number }[];
  assert.equal(subs[0].n, 1);
});

test('delete_trash_drive_only_city_folders: 그 도시 바운더리·링크 폴더만 휴지통으로(지우지 않음), 조사DB는 그대로', async (t) => {
  const { pg, handler, adminToken, drive, storage } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');
  await createCity(handler, adminToken, '다른시');
  const dbId = await storage.ensurePath(dbDir('20261103', '조사자'));
  const boundaryId = (await storage.findPath(boundaryDir('옛시')))!;
  const networkId = (await storage.findPath(networkDir('옛시')))!;
  const before = drive.files.size;

  const res = await call(handler, adminToken, { action: 'city_delete', city_id: cityId, confirm_name: '옛시', trash_drive: true });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { deleted: true, name: '옛시', drive_trashed: true, trashed: 2 });
  assert.deepEqual(await cityNames(pg), ['다른시']);
  assert.equal(drive.files.size, before); // 영구 삭제 없음
  assert.equal(drive.files.get(boundaryId)?.trashed, true);
  assert.equal(drive.files.get(networkId)?.trashed, true);
  const trashed = [...drive.files.values()].filter((f) => f.trashed).map((f) => f.id).sort();
  assert.deepEqual(trashed, [boundaryId, networkId].sort());
  assert.equal(await storage.findPath(dbDir('20261103', '조사자')), dbId);
  assert.ok(await storage.findPath(boundaryDir('다른시')));
  assert.equal(drive.calls.filter((c) => c.method === 'DELETE').length, 0);
});

test('delete_trash_failure_reports_drive_trashed_false: 휴지통 실패해도 도시는 지워지고 drive_trashed:false', async (t) => {
  const { pg, handler, adminToken, drive, storage } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');
  drive.failTrash = true;

  const res = await call(handler, adminToken, { action: 'city_delete', city_id: cityId, confirm_name: '옛시', trash_drive: true });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { deleted: true, name: '옛시', drive_trashed: false });
  assert.deepEqual(await cityNames(pg), []);
  assert.ok(await storage.findPath(boundaryDir('옛시')));
});

test('delete_trash_nothing_found_reports_drive_trashed_false: 옮길 폴더가 없으면 drive_trashed:false, trashed:0', async (t) => {
  const { pg, handler, adminToken, drive, storage } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');
  for (const dir of [boundaryDir('옛시'), networkDir('옛시')]) drive.files.delete((await storage.findPath(dir))!);

  const res = await call(handler, adminToken, { action: 'city_delete', city_id: cityId, confirm_name: '옛시', trash_drive: true });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { deleted: true, name: '옛시', drive_trashed: false, trashed: 0 });
  assert.deepEqual(await cityNames(pg), []);
});

test('delete_without_trash_leaves_drive', async (t) => {
  const { pg, handler, adminToken, drive, storage } = await fullSetup(t);
  const cityId = await createCity(handler, adminToken, '옛시');
  const before = [...drive.files.values()].map((f) => ({ ...f }));

  const res = await call(handler, adminToken, { action: 'city_delete', city_id: cityId, confirm_name: '옛시', trash_drive: false });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { deleted: true, name: '옛시' });
  assert.deepEqual(await cityNames(pg), []);
  assert.deepEqual([...drive.files.values()], before);
  assert.ok(await storage.findPath(boundaryDir('옛시')));
});
