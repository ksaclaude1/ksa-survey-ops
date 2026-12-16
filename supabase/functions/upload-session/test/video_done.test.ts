// 155차 제출 줄 「영상 완료」: video_complete가 (날, 이름)을 적고, 대시보드·submissions_for 응답에 video_done.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { makeDriveStorage } from '../drive.ts';
import { resetTokenCache } from '../google_token.ts';
import { videoDbDir } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

test('155차 video_done: 영상조사DB를 올린 이름이 그날 대시보드·지난 날 제출에', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-11-27T09:00:00Z'), () => {});
  const tok = await tokenFor(e, '배준호', eA);
  const call = async (body: Record<string, unknown>) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${tok}` }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as any };
  };
  await call({ action: 'me' });
  const city = (await call({ action: 'city_create', name: '제다' })).json.id as number;
  assert.deepEqual((await call({ action: 'dashboard', city_id: city, polygons: false })).json.video_done, []);

  const storage = makeDriveStorage(e, drive.fetch, () => {});
  const folder = await storage.ensurePath([...videoDbDir('20261125', '말릭1'), 'DB']);
  await storage.putSmall(folder, 'etc.db', 'etc');
  const f = (await storage.findFile(folder, 'etc.db'))!;
  const r = await call({ action: 'video_complete', day: '20261125', label: '말릭1', files: [{ rel: 'DB/etc.db', size: f.size, md5: f.md5 }] });
  assert.deepEqual([r.status, r.json], [200, { missing: [] }]);

  assert.deepEqual((await call({ action: 'submissions_for', day: '2026-11-25' })).json.video_done, ['말릭1']);
  assert.deepEqual((await call({ action: 'dashboard', city_id: city, polygons: false })).json.video_done, []); // 오늘(11-27)은 아님
  assert.equal((await call({ action: 'submissions_for', day: '2026-11-26' })).json.video_done.length, 7); // 마이그레이션이 채운 11-26 일괄 7명
});
