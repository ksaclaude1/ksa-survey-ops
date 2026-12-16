// 76차: work_schedule_set(관리자, 도시 투입 계획표 통째로 + 원본 Drive) · work_schedule_get(누구나).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

async function setup(t: TestContext) {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 조사자: eS }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-11-10T09:00:00Z'), () => {});
  const admin = await tokenFor(e, '배준호', eA);
  const surveyor = await tokenFor(e, '조사자', eS);
  const call = async (token: string, body: Record<string, unknown>) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as any };
  };
  await call(admin, { action: 'me' });
  await call(surveyor, { action: 'me' });
  const a = (await call(admin, { action: 'city_create', name: '제다' })).json.id as number;
  return { drive, call, admin, surveyor, a };
}

const b64 = (s: string) => btoa(s); // 글은 ASCII만
const live = (drive: FakeDrive) => [...drive.files.values()].filter((f) => !f.trashed && f.mimeType !== 'application/vnd.google-apps.folder');

test('work_schedule_set: 관리자만 · 통째로 바꾼다 · 원본은 Drive, 옛 원본은 휴지통', async (t) => {
  const { drive, call, admin, surveyor, a } = await setup(t);
  const set = (token: string, rows: unknown, file?: unknown) => call(token, { action: 'work_schedule_set', city_id: a, rows, ...(file ? { file } : {}) });
  const r1 = [{ name: '맹수영', day: '2026-11-17', kind: 'main' }, { name: '맹수영', day: '2026-11-18', kind: 'alley' }];
  assert.equal((await set(surveyor, r1)).status, 403);
  assert.deepEqual((await set(admin, r1, { name: '제다투입인원.xlsx', data: b64('first') })).json, { count: 2, drive: 'ok' });
  assert.deepEqual(live(drive).map((f) => f.name), ['20261110-120000_제다투입인원.xlsx']);
  const got = (await call(surveyor, { action: 'work_schedule_get', city_id: a })).json;
  assert.deepEqual(got.rows, r1);
  assert.equal(got.file_name, '제다투입인원.xlsx');
  assert.ok(got.uploaded_at);
  // 바꾸기 — 앞 줄은 사라지고, 같은 이름 원본도 새 파일 하나만 남는다(옛 것은 휴지통)
  const r2 = [{ name: '최호진', day: '2026-11-19', kind: 'alley' }];
  drive.files.forEach((f) => { if (!f.trashed && f.mimeType !== 'application/vnd.google-apps.folder') f.name = `old_${f.name}`; });
  assert.deepEqual((await set(admin, r2, { name: '제다투입인원.xlsx', data: b64('second') })).json, { count: 1, drive: 'ok' });
  assert.deepEqual(live(drive).map((f) => f.content ?? ''), ['second']);
  assert.equal([...drive.files.values()].filter((f) => f.trashed).length, 1);
  assert.deepEqual((await call(admin, { action: 'work_schedule_get', city_id: a })).json.rows, r2);
  // 원본 없이도(drive none), [] = 지우기
  assert.deepEqual((await set(admin, [])).json, { count: 0, drive: 'none' });
  assert.deepEqual((await call(admin, { action: 'work_schedule_get', city_id: a })).json, { uploaded_at: null, file_name: null, rows: [] });
});

test('work_schedule_set: Drive가 실패해도 계획표는 저장(drive failed)', async (t) => {
  const { drive, call, admin, a } = await setup(t);
  const set = (data: string) => call(admin, { action: 'work_schedule_set', city_id: a, rows: [{ name: '맹수영', day: '2026-11-17', kind: data === 'a' ? 'main' : 'alley' }], file: { name: 'x.xlsx', data: b64(data) } });
  assert.equal((await set('a')).json.drive, 'ok');
  drive.failTrash = true; // 옛 원본을 휴지통으로 못 보냄
  assert.deepEqual((await set('b')).json, { count: 1, drive: 'failed' });
  assert.deepEqual((await call(admin, { action: 'work_schedule_get', city_id: a })).json.rows, [{ name: '맹수영', day: '2026-11-17', kind: 'alley' }]);
});

test('work_schedule_set·get: 모양 검사', async (t) => {
  const { call, admin, a } = await setup(t);
  const row = { name: '맹수영', day: '2026-11-17', kind: 'main' };
  const bad = [
    { city_id: a, rows: 'x' },
    { city_id: a, rows: [{ ...row, day: '2026-02-30' }] },
    { city_id: a, rows: [{ ...row, kind: 'rest' }] },
    { city_id: a, rows: [{ ...row, name: '' }] },
    { city_id: a, rows: [{ ...row, name: ' 맹수영' }] },
    { city_id: a, rows: [{ ...row, name: '가'.repeat(21) }] },
    { city_id: a, rows: [row, { ...row, kind: 'alley' }] }, // 같은 사람 같은 날 두 번
    { city_id: a, rows: Array.from({ length: 5001 }, () => row) },
    { city_id: a, rows: [], file: { name: 'x.exe', data: b64('x') } },
    { city_id: a, rows: [], file: { name: 'x.xlsx', data: '!!!!' } },
    { city_id: a, rows: [], file: { name: '../x.xlsx', data: b64('x') } },
    { rows: [] },
  ];
  for (const body of bad) {
    const r = await call(admin, { action: 'work_schedule_set', ...body });
    assert.ok(r.status === 400 || r.status === 413, `${r.status} ${JSON.stringify(body).slice(0, 80)}`);
  }
  assert.equal((await call(admin, { action: 'work_schedule_set', city_id: 99999, rows: [] })).status, 404);
  assert.equal((await call(admin, { action: 'work_schedule_get' })).status, 400);
  assert.equal((await call(admin, { action: 'work_schedule_get', city_id: 99999 })).status, 404);
});

test('74차 이름 바꾸기는 투입 계획표 이름도 함께 바꾼다', async (t) => {
  const { call, admin, a } = await setup(t);
  await call(admin, { action: 'work_schedule_set', city_id: a, rows: [{ name: '조사자', day: '2026-11-17', kind: 'alley' }] });
  const r = await call(admin, { action: 'user_rename', name: '조사자', new_name: '새조사자' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual((await call(admin, { action: 'work_schedule_get', city_id: a })).json.rows, [{ name: '새조사자', day: '2026-11-17', kind: 'alley' }]);
});
