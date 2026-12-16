// 111차: 새 업로더가 등록되면 옛 업로더는 못 올린다 — X-Uploader-Version < 등록된 판(.sha256 version=)이면 426 update_required.
// 헤더 없음 = exe만 부르는 액션만 막는다(홈페이지 skip_today는 그대로). 새 판으로 바꾸는 길(installer_*·whoami)은 늘 연다.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-05T00:00:00Z');
const DAY = '20261105';
type Handler = (req: Request) => Promise<Response>;

function call(handler: Handler, token: string, body: unknown, version?: string): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (version !== undefined) headers['X-Uploader-Version'] = version;
  return handler(new Request('https://x.test/', { method: 'POST', headers, body: JSON.stringify(body) }));
}

const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');
const sha = (b: Uint8Array, v: number) =>
  new TextEncoder().encode(`${createHash('sha256').update(b).digest('hex')}\r\npython=3.12 pyinstaller=6\r\nversion=${v}\r\n`);

/** version이 있으면 관리자 화면과 같은 길로 KSA_Uploader_v{version}.exe + .sha256을 올린 뒤, 새 handler(캐시 비움)를 돌려준다. */
type Setup = { handler: Handler; surveyor: string; drive: FakeDrive; clock: { now: Date }; broken: { on: boolean }; logs: unknown[][] };

async function setup(t: TestContext, version?: number): Promise<Setup> {
  resetTokenCache();
  const drive = new FakeDrive();
  const broken = { on: false }; // true면 Drive가 JSON 아닌 응답(읽기 실패)
  const pg = await makePg(async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    if (broken.on && u.startsWith('https://www.googleapis.com/drive')) return new Response('not json', { status: 200 });
    return drive.fetch(url, init);
  });
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const up = makeHandler(e, pg.fetch, () => NOW, quiet);
  const admin = await tokenFor(e, '배준호', eAdmin);
  await call(up, admin, { action: 'me' });
  if (version !== undefined) {
    const exe = Uint8Array.from({ length: 300 }, (_, i) => (i * 7 + version) & 0xff);
    const files = [{ name: `KSA_Uploader_v${version}.exe`, bytes: exe }, { name: `KSA_Uploader_v${version}.exe.sha256`, bytes: sha(exe, version) }];
    const descs = files.map((f) => ({ kind: 'installer', name: f.name, size: f.bytes.length, md5: md5(f.bytes) }));
    const { results } = (await (await call(up, admin, { action: 'asset_sessions', files: descs })).json()) as { results: { url?: string }[] };
    for (const [i, r] of results.entries()) {
      const res = await up(new Request('https://x.test/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin}`, 'X-Action': 'asset_chunk', 'X-Upload-Url': r.url!, 'X-Chunk-Start': '0', 'X-Total-Size': String(files[i].bytes.length) },
        body: files[i].bytes,
      }));
      assert.equal(res.status, 200);
    }
  }
  const clock = { now: NOW };
  const logs: unknown[][] = [];
  const handler = makeHandler(e, pg.fetch, () => clock.now, (...a: unknown[]) => logs.push(a));
  return { handler, surveyor: await tokenFor(e, '조사자', eSurveyor), drive, clock, broken, logs };
}

const SESSIONS = { action: 'sessions', day: DAY, files: [] };
const COMPLETE = { action: 'complete', day: DAY, files: [], link_md5: null, skipped: true };

test('b111_lower_version_426: 등록된 판보다 낮은 헤더면 sessions·complete가 426 update_required', async (t) => {
  const { handler, surveyor } = await setup(t, 25);
  for (const body of [SESSIONS, COMPLETE, { action: 'day_state', day: DAY }, { action: 'my_day_result', day: DAY }, { action: 'skip_today' }]) {
    const res = await call(handler, surveyor, body, '24');
    assert.equal(res.status, 426, body.action);
    assert.deepEqual(await res.json(), { error: 'update_required' });
  }
  assert.equal((await call(handler, surveyor, SESSIONS, 'abc')).status, 426); // 모양이 틀린 헤더 = 0
});

test('b111_equal_or_higher_passes: 같거나 높은 판은 지나간다', async (t) => {
  const { handler, surveyor } = await setup(t, 25);
  for (const v of ['25', '26']) {
    assert.equal((await call(handler, surveyor, { action: 'day_state', day: DAY }, v)).status, 200, v);
    assert.equal((await call(handler, surveyor, { action: 'my_day_result', day: DAY }, v)).status, 200, v);
    assert.notEqual((await call(handler, surveyor, SESSIONS, v)).status, 426, v);
    assert.notEqual((await call(handler, surveyor, COMPLETE, v)).status, 426, v);
  }
});

test('b111_missing_header: exe만 부르는 액션은 426, 홈페이지가 부르는 skip_today는 지나간다', async (t) => {
  const { handler, surveyor } = await setup(t, 25);
  for (const action of ['sessions', 'complete', 'day_state', 'day_unskip', 'download_list', 'uploader_boundaries', 'uploader_take', 'boundaries_finish', 'my_day_result']) {
    assert.equal((await call(handler, surveyor, { action, day: DAY })).status, 426, action);
  }
  assert.notEqual((await call(handler, surveyor, { action: 'skip_today' })).status, 426);
});

test('b178_iwizard_agent_not_gated: iWizard 실행기(X-Ksa-Client)는 옛 업로더 판이어도 426이 아니다', async (t) => {
  const { handler, surveyor } = await setup(t, 25);
  const res = await handler(new Request('https://x.test/', {
    method: 'POST', body: JSON.stringify({ action: 'day_state', day: DAY }),
    headers: { Authorization: `Bearer ${surveyor}`, 'X-Uploader-Version': '20', 'X-Ksa-Client': 'iwizard-agent' },
  }));
  assert.equal(res.status, 200);
  assert.equal((await call(handler, surveyor, { action: 'day_state', day: DAY }, '20')).status, 426); // 표시 없으면 그대로 막힘
});

test('b111_update_path_open: installer_info·installer_get·whoami·names는 옛 판도 늘 된다', async (t) => {
  const { handler, surveyor } = await setup(t, 25);
  for (const v of ['1', undefined]) {
    const info = await call(handler, surveyor, { action: 'installer_info' }, v);
    assert.equal(info.status, 200);
    assert.equal(((await info.json()) as { version: string }).version, '25');
    assert.equal((await call(handler, surveyor, { action: 'installer_get' }, v)).status, 200);
    assert.equal((await call(handler, surveyor, { action: 'whoami' }, v)).status, 200);
    assert.equal((await call(handler, '', { action: 'names' }, v)).status, 200);
  }
});

test('b111_no_installer_open: 등록된 업로더가 없으면 막지 않는다', async (t) => {
  const { handler, surveyor } = await setup(t);
  assert.equal((await call(handler, surveyor, { action: 'day_state', day: DAY }, '1')).status, 200);
  assert.equal((await call(handler, surveyor, { action: 'day_state', day: DAY })).status, 200);
  assert.notEqual((await call(handler, surveyor, SESSIONS)).status, 426);
});

// 사용자 "최대한 supabase 할당량 사용하지마": 판 읽기는 인스턴스마다 10분에 한 번, 검사 대상 exe 요청이 왔을 때만. DB RPC는 늘지 않는다.
test('b111_reads_once_per_10min: 웹·검사 밖 요청은 안 읽고, 검사 대상은 10분에 한 번(동시 요청도 한 번)', async (t) => {
  const { handler, surveyor, drive, clock } = await setup(t, 25);
  const before = drive.calls.length;
  await call(handler, surveyor, { action: 'skip_today' }); // 웹(헤더 없음)
  await call(handler, surveyor, { action: 'skip_today' });
  assert.equal(drive.calls.length, before); // 웹 요청은 판을 안 읽는다
  const base = drive.calls.length;
  await Promise.all([1, 2, 3].map(() => call(handler, surveyor, { action: 'day_state', day: DAY }, '25')));
  const first = drive.calls.length - base;
  assert.ok(first > 0);
  for (let i = 0; i < 5; i++) await call(handler, surveyor, { action: 'day_state', day: DAY }, '25');
  assert.equal(drive.calls.length - base, first); // 10분 안: 더 안 읽는다
  clock.now = new Date(NOW.getTime() + 10 * 60_000);
  await call(handler, surveyor, { action: 'day_state', day: DAY }, '25');
  assert.equal(drive.calls.length - base, first * 2); // 10분 뒤 한 번 더
});

test('b111_read_fail_keeps_last: 못 읽으면 마지막 값으로 계속 막고, 처음부터 모르면 막지 않는다', async (t) => {
  const { handler, surveyor, clock, broken, logs } = await setup(t, 25);
  assert.equal((await call(handler, surveyor, { action: 'day_state', day: DAY }, '24')).status, 426); // 25를 읽어 둠
  broken.on = true;
  clock.now = new Date(NOW.getTime() + 11 * 60_000);
  assert.equal((await call(handler, surveyor, { action: 'day_state', day: DAY }, '24')).status, 426); // 읽기 실패 → 마지막 값 25
  assert.deepEqual(logs.filter((l) => l[0] === 'min_uploader'), [['min_uploader', 'unreadable']]);

  const cold = await setup(t, 25);
  cold.broken.on = true;
  assert.notEqual((await call(cold.handler, cold.surveyor, SESSIONS, '1')).status, 426); // 아는 값이 없음 → 막지 않음
});
