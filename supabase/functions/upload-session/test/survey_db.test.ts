// 69차 [조사DB 내려받기]: survey_db_list·survey_db_get — 조사자·관리자만, 자리표시 제외, 현장 조사자 = GPSLog만(목록·받기 둘 다).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makeDriveStorage } from '../drive.ts';
import { dbDir } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-10T06:00:00Z');
const DAY = '2026-11-10';
const MD5 = 'a'.repeat(32);

async function setup(t: TestContext) {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const e: Env = env();
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const tokens: Record<string, string> = {};
  for (const [i, [name, admin, surveyor, field]] of ([['관리자', true, false, false], ['가', false, true, false], ['현장', false, true, true], ['손님', false, false, false]] as const).entries()) {
    const entry = await pinEntry(String(1000 + i), String(i).repeat(32));
    await pg.query('insert into users (name, pin_entry, is_admin, is_surveyor, is_field) values ($1, $2, $3, $4, $5)', [name, entry, admin, surveyor, field]);
    tokens[name] = await tokenFor(e, name, entry);
  }
  const storage = makeDriveStorage(e, drive.fetch, quiet);
  let n = 0;
  const seed = async (name: string, rel: string, opts: { md5?: string; bytes?: Uint8Array } = {}) => {
    const segs = rel.split('/');
    const file = segs.pop()!;
    const folder = await storage.ensurePath([...dbDir(DAY.replaceAll('-', ''), name), ...segs]);
    drive.seedFile(`f${++n}`, file, folder, { md5: MD5, ...opts });
  };
  const call = (who: string, body: unknown) =>
    handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${tokens[who]}` }, body: JSON.stringify(body) }));
  return { seed, call };
}

test('survey_db_list: 조사자·관리자만, 자리표시 제외, 현장 조사자는 GPSLog만', async (t) => {
  const s = await setup(t);
  await s.seed('가', 'DB/a.db');
  await s.seed('가', 'GPSLog/1/g.gpx');
  await s.seed('가', 'DB/half.db', { md5: '' }); // 덜 올라간 자리표시
  await s.seed('현장', 'DB/x.db');
  await s.seed('현장', 'GPSLog/2/h.gpx');
  const body = { action: 'survey_db_list', day: DAY, names: ['가', '현장', '없는사람'] };
  assert.equal((await s.call('손님', body)).status, 403);
  for (const who of ['가', '관리자']) {
    const r = await s.call(who, body);
    assert.equal(r.status, 200);
    const out = await r.json();
    assert.deepEqual(out.people.map((p: { name: string; field: boolean; files: { rel: string }[] }) => [p.name, p.field, p.files.map((f) => f.rel)]), [
      ['가', false, ['DB/a.db', 'GPSLog/1/g.gpx']],
      ['현장', true, ['GPSLog/2/h.gpx']],
      ['없는사람', false, []],
    ]);
  }
  for (const bad of [{ names: [] }, { names: ['가', '가'] }, { names: ['../x'] }, { names: ['가'], day: '2026-11-11' }, { names: 'x' }]) {
    assert.equal((await s.call('가', { ...body, ...bad })).status, 400, JSON.stringify(bad));
  }
});

test('survey_db_get: 바이트 그대로 · 현장 조사자의 GPSLog 밖은 404 · 조각', async (t) => {
  const s = await setup(t);
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  await s.seed('현장', 'GPSLog/2/h.gpx', { bytes });
  await s.seed('현장', 'DB/x.db', { bytes });
  const r = await s.call('가', { action: 'survey_db_get', day: DAY, name: '현장', rel: 'GPSLog/2/h.gpx' });
  assert.equal(r.status, 200);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), bytes);
  assert.equal((await s.call('가', { action: 'survey_db_get', day: DAY, name: '현장', rel: 'DB/x.db' })).status, 404);
  assert.equal((await s.call('손님', { action: 'survey_db_get', day: DAY, name: '현장', rel: 'GPSLog/2/h.gpx' })).status, 403);
  const part = await s.call('관리자', { action: 'survey_db_get', day: DAY, name: '현장', rel: 'GPSLog/2/h.gpx', offset: 1, length: 2, size: 5 });
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.slice(1, 3));
  assert.equal((await s.call('관리자', { action: 'survey_db_get', day: DAY, name: '현장', rel: 'GPSLog/2/h.gpx', offset: 0, length: 2, size: 9 })).status, 409);
});
