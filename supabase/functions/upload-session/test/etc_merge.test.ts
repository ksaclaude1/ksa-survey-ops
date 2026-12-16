// 30차 ETC 병합: 전원 제출 → etc_merges '대기' + dispatch 'etc_merge', 러너 seq 경합, [다시 병합], 상태·내려받기 액션.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { makeDb } from '../db.ts';
import { resetTokenCache, type FetchFn } from '../google_token.ts';
import { createHash } from 'node:crypto';
import { ETC_BASE_NAME, ROOT, etcBaseDir } from '../paths.ts';
import { makeDriveStorage } from '../drive.ts';
import { MAX_ETC_BYTES } from '../etc_merge.ts';
import { riyadhToday } from '../validate.ts';
import { afterSubmission } from '../compute.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const NOW = new Date('2026-11-05T06:00:00Z');
const DAY = riyadhToday(NOW);
const TOKEN = 'ghp_secret_test_token_value';
const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);

type Setup = {
  pg: Pg;
  drive: FakeDrive;
  e: Env;
  fetchFn: FetchFn;
  etc: unknown[]; // 보낸 etc_merge client_payload
  logs: unknown[][];
  handler: (req: Request) => Promise<Response>;
  tokens: Record<string, string>;
};

// 관리자(조사 안 함), 가·나(배정된 조사자).
async function setup(t: TestContext, opts: { github?: boolean; status?: number } = {}): Promise<Setup> {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const etc: unknown[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    if (String(url).startsWith('https://api.github.com/')) {
      const body = JSON.parse(String(init?.body));
      if (body.event_type === 'etc_merge') {
        etc.push(body.client_payload);
        return new Response(null, { status: opts.status ?? 204 });
      }
      return new Response(null, { status: 204 });
    }
    return pg.fetch(url, init);
  };
  const e: Env = opts.github === false ? env() : { ...env(), GITHUB_REPO: 'owner/repo', GITHUB_TOKEN: TOKEN };
  const tokens: Record<string, string> = {};
  for (const [i, [name, admin, surveyor]] of ([['관리자', true, false], ['가', false, true], ['나', false, true]] as const).entries()) {
    const entry = await pinEntry(String(1000 + i), String(i).repeat(32));
    await pg.query('insert into users (name, pin_entry, is_admin, is_surveyor) values ($1, $2, $3, $4)', [name, entry, admin, surveyor]);
    tokens[name] = await tokenFor(e, name, entry);
  }
  const [{ id }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  for (const [bid, who] of [['B1', '가'], ['B2', '나']]) {
    await pg.query("insert into boundaries (city_id, bid, polygon, assignee, status_auto) values ($1, $2, $3::jsonb, $4, '진행중')", [id, bid, POLYGON, who]);
  }
  const logs: unknown[][] = [];
  const handler = makeHandler(e, fetchFn, () => NOW, (...a) => logs.push(a));
  return { pg, drive, e, fetchFn, etc, logs, handler, tokens };
}

function call(s: Setup, who: string, body: unknown): Promise<Response> {
  return s.handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${s.tokens[who]}` }, body: JSON.stringify(body) }));
}

async function row(pg: Pg): Promise<{ status: string; seq: number; error: string | null } | undefined> {
  const [r] = (await pg.query('select status, seq::int as seq, error from etc_merges where day = $1', [DAY])) as never[];
  return r;
}

test('all_submitted_dispatches_etc_merge: 마지막 제출에 한 번, 30분 안 다시는 안 보냄', async (t) => {
  const s = await setup(t);
  await call(s, '가', { action: 'skip_today' });
  assert.deepEqual(s.etc, []); // 아직 나가 안 냄
  assert.equal(await row(s.pg), undefined);
  await call(s, '나', { action: 'skip_today' });
  assert.deepEqual(s.etc, [{ day: DAY }]);
  assert.equal((await row(s.pg))?.status, '대기');
  await afterSubmission(makeDb(s.e, s.fetchFn), s.e, s.fetchFn, () => {}, DAY); // 같은 날 다시 올림(30분 안)
  assert.equal(s.etc.length, 1);
  assert.ok(!JSON.stringify(s.logs).includes(TOKEN));
});

test('reupload_after_done_requeues: 완료 뒤 다시 올리면 대기 + dispatch, 병합 중 끝 기록은 새 요청을 안 덮음', async (t) => {
  const s = await setup(t);
  await call(s, '가', { action: 'skip_today' });
  await call(s, '나', { action: 'skip_today' });
  const [{ v: seq1 }] = (await s.pg.query('select etc_merge_start($1::date)::int as v', [DAY])) as { v: number }[];
  assert.equal((await row(s.pg))?.status, '병합 중');

  await afterSubmission(makeDb(s.e, s.fetchFn), s.e, s.fetchFn, () => {}, DAY); // 병합 중에 다시 올림
  assert.equal(s.etc.length, 2);
  assert.deepEqual([(await row(s.pg))?.status, (await row(s.pg))?.seq], ['대기', seq1 + 1]);

  const [{ v: stale }] = (await s.pg.query(
    "select etc_merge_finish($1::date, $2, '완료', 2, 10, 'x.db', null) as v", [DAY, seq1])) as { v: boolean }[];
  assert.equal(stale, false);
  assert.equal((await row(s.pg))?.status, '대기'); // 덮지 않음
  assert.deepEqual(((await s.pg.query('select unnest(etc_merge_pending())::text as d')) as { d: string }[]).map((r) => r.d), [DAY]);

  const [{ v: seq2 }] = (await s.pg.query('select etc_merge_start($1::date)::int as v', [DAY])) as { v: number }[];
  await s.pg.query("select etc_merge_finish($1::date, $2, '완료', 2, 10, 'x.db', null)", [DAY, seq2]);
  assert.equal((await row(s.pg))?.status, '완료');
  await afterSubmission(makeDb(s.e, s.fetchFn), s.e, s.fetchFn, () => {}, DAY); // 완료 뒤 [조사DB 수정]
  assert.equal(s.etc.length, 3);
  assert.equal((await row(s.pg))?.status, '대기');
});

test('no_github_no_etc: GitHub 설정 전이면 etc_merges도 안 건드림', async (t) => {
  const s = await setup(t, { github: false });
  await call(s, '가', { action: 'skip_today' });
  await call(s, '나', { action: 'skip_today' });
  assert.equal(await row(s.pg), undefined);
});

test('etc_merge_status: 누구나, 오류는 관리자만, 행 없으면 null, 날짜 검사', async (t) => {
  const s = await setup(t);
  const get = async (who: string, body: Record<string, unknown> = {}) => {
    const r = await call(s, who, { action: 'etc_merge_status', ...body });
    return { status: r.status, body: await r.json() };
  };
  assert.deepEqual((await get('가')).body, { day: DAY, all_in: false, status: null });
  await s.pg.query("insert into etc_merges (day, status, error) values ($1, '실패', 'merge core 실패')", [DAY]);
  const sv = await get('가', { day: DAY });
  assert.equal(sv.body.status, '실패');
  assert.equal(sv.body.error, null);
  assert.equal((await get('관리자')).body.error, 'merge core 실패');
  assert.equal((await get('가', { day: '2026-13-01' })).status, 400);
  assert.equal((await get('가', { day: '2099-01-01' })).status, 400); // 미래
  assert.equal((await get('가', { day: 20261105 })).status, 400);
});

test('etc_merge_request: 관리자만, 대기+dispatch, 보내기 실패면 실패(dispatch_failed)·502, GitHub 없으면 503', async (t) => {
  const s = await setup(t);
  assert.equal((await call(s, '가', { action: 'etc_merge_request', day: DAY })).status, 403);
  assert.equal(s.etc.length, 0);
  assert.equal((await call(s, '관리자', { action: 'etc_merge_request', day: DAY })).status, 200);
  assert.deepEqual(s.etc, [{ day: DAY }]);
  assert.equal((await call(s, '관리자', { action: 'etc_merge_request', day: DAY })).status, 200); // 관리자는 30분 안이어도 다시
  assert.equal(s.etc.length, 2);

  const bad = await setup(t, { status: 500 });
  assert.equal((await call(bad, '관리자', { action: 'etc_merge_request', day: DAY })).status, 502);
  assert.deepEqual([(await row(bad.pg))?.status, (await row(bad.pg))?.error], ['실패', 'dispatch_failed']);

  const off = await setup(t, { github: false });
  assert.equal((await call(off, '관리자', { action: 'etc_merge_request', day: DAY })).status, 503);
});

test('etc_merge_get: 누구나 받음(바이트 그대로, ETC_병합/{날짜}_ETC/etc.db), 없으면 404', async (t) => {
  const s = await setup(t);
  assert.equal((await call(s, '가', { action: 'etc_merge_get', day: DAY })).status, 404);
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  seedMerged(s, bytes);
  s.drive.seedFile('old', `${DAY.replaceAll('-', '')}_ETC_병합.db`, 'm', { bytes: new Uint8Array([9]) }); // 30차 옛 이름은 안 본다
  s.drive.seedFolder('d1', '20261101_ETC', 'm'); // 날짜 폴더만 있고 etc.db 없음
  const r = await call(s, '가', { action: 'etc_merge_get', day: DAY });
  assert.equal(r.status, 200);
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), bytes);
  assert.equal((await call(s, '가', { action: 'etc_merge_get', day: '2026-11-01' })).status, 404); // 다른 날 파일 없음
});

test('136차 etc_merged_file: 누구나 그날 병합본 {id, size, md5} + Drive 토큰(exe가 Drive에서 바로 받음), 없으면 null', async (t) => {
  const s = await setup(t);
  const none = await call(s, '가', { action: 'etc_merged_file', day: DAY });
  assert.equal(none.status, 200);
  assert.equal(await none.json(), null);
  const bytes = new Uint8Array([0, 1, 2, 250, 255]);
  seedMerged(s, bytes);
  const r = await call(s, '가', { action: 'etc_merged_file', day: DAY });
  assert.equal(r.status, 200);
  const j = await r.json() as Record<string, unknown>;
  assert.equal(j.day, DAY);
  assert.equal(j.size, bytes.length);
  assert.equal(j.md5, createHash('md5').update(bytes).digest('hex'));
  assert.equal(typeof j.id, 'string');
  assert.equal(typeof j.access_token, 'string');
  assert.equal((await call(s, '가', { action: 'etc_merged_file', day: '2099-01-01' })).status, 400); // 앞날은 안 됨
});

test('reupload_after_cron_not_all_submitted_requeues: 행이 있으면(마감 cron이 이미 병합) 전원 아니어도 다시 대기 (리뷰 I1)', async (t) => {
  const s = await setup(t);
  // 18:00 cron이 그날을 병합(나는 끝내 안 냄) — 행이 생기고 완료.
  const [{ v: seq }] = (await s.pg.query('select etc_merge_start($1::date)::int as v', [DAY])) as { v: number }[];
  await s.pg.query("select etc_merge_finish($1::date, $2, '완료', 1, 10, 'x.db', null)", [DAY, seq]);
  await call(s, '가', { action: 'skip_today' }); // 가만 제출(나는 아직) — 예전엔 전원 아님 → null
  assert.deepEqual(s.etc, [{ day: DAY }]);
  assert.equal((await row(s.pg))?.status, '대기');
});

test('etc_merge_abort: 병합 중 전부 + 그날(없으면 만듦) + pending이면 대기 전부 → 실패, 완료는 그대로 (리뷰 I2)', async (t) => {
  const s = await setup(t);
  await s.pg.query(`insert into etc_merges (day, status) values ('2026-11-01', '병합 중'), ('2026-11-02', '대기'), ('2026-11-03', '완료')`);
  const [{ n }] = (await s.pg.query("select etc_merge_abort($1::date, 'runner_failed', false) as n", [DAY])) as { n: number }[];
  assert.equal(n, 2); // 11-01(병합 중) + 그날(새로 만든 대기)
  const st = async () => Object.fromEntries(((await s.pg.query('select day::text as d, status, error from etc_merges order by day')) as { d: string; status: string; error: string }[]).map((r) => [r.d, [r.status, r.error]]));
  assert.deepEqual(await st(), {
    '2026-11-01': ['실패', 'runner_failed'], '2026-11-02': ['대기', null], '2026-11-03': ['완료', null], [DAY]: ['실패', 'runner_failed'],
  });
  await s.pg.query("select etc_merge_abort(null, 'ETC_DB_PASSWORD 없음', true)");
  assert.deepEqual((await st())['2026-11-02'], ['실패', 'ETC_DB_PASSWORD 없음']);
});

test('started_at: start가 기록하고 상태에 실림 (리뷰 m8)', async (t) => {
  const s = await setup(t);
  await s.pg.query('select etc_merge_start($1::date)', [DAY]);
  const body = await (await call(s, '가', { action: 'etc_merge_status' })).json();
  assert.equal(body.status, '병합 중');
  assert.ok(typeof body.started_at === 'string');
});

function seedMerged(s: Setup, bytes: Uint8Array, size?: number): void {
  s.drive.seedFolder('r', ROOT, 'root');
  s.drive.seedFolder('e', 'ETC', 'r');
  s.drive.seedFolder('m', 'ETC_병합', 'e');
  s.drive.seedFolder('d', `${DAY.replaceAll('-', '')}_ETC`, 'm');
  s.drive.seedFile('f', 'etc.db', 'd', { bytes });
  if (size !== undefined) s.drive.files.get('f')!.size = String(size);
}

test('etc_merge_get_range: {offset, length} 조각 + X-Total-Size, 모양 검사, 300 MB 상한 (리뷰 m5)', async (t) => {
  const s = await setup(t);
  const bytes = Uint8Array.from({ length: 10 }, (_, i) => i * 3);
  seedMerged(s, bytes);
  const r = await call(s, '가', { action: 'etc_merge_get', day: DAY, offset: 4, length: 4, size: 10 });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('X-Total-Size'), '10');
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), bytes.slice(4, 8));
  const tail = await call(s, '가', { action: 'etc_merge_get', day: DAY, offset: 8, length: 100, size: 10 });
  assert.deepEqual(new Uint8Array(await tail.arrayBuffer()), bytes.slice(8)); // 끝을 넘으면 파일 끝까지
  assert.equal(tail.headers.get('Content-Length'), '2');
  // 재리뷰 n4: 화면이 아는 전체 크기와 다르면(받는 사이 파일이 바뀜) 409 changed
  const changed = await call(s, '가', { action: 'etc_merge_get', day: DAY, offset: 0, length: 4, size: 12 });
  assert.deepEqual([changed.status, await changed.json()], [409, { error: 'changed' }]);
  for (const bad of [{ offset: -1, length: 4, size: 10 }, { offset: 0, size: 10 }, { offset: 0, length: 0, size: 10 },
    { offset: 0, length: 33 * 1024 * 1024, size: 10 }, { offset: 10, length: 1, size: 10 }, { offset: 0, length: 4 }]) {
    assert.equal((await call(s, '가', { action: 'etc_merge_get', day: DAY, ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal(MAX_ETC_BYTES, 300 * 1024 * 1024);
  s.drive.files.get('f')!.size = String(MAX_ETC_BYTES + 1);
  assert.equal((await call(s, '가', { action: 'etc_merge_get', day: DAY })).status, 413);
});

test('etc_base_upload: 관리자만, ETC/ETC_병합/기준/ETC_start_base.db로(이름 고정), 정보 한 줄 (리뷰 m11)', async (t) => {
  const s = await setup(t);
  const bytes = Uint8Array.from({ length: 20 }, (_, i) => i);
  const desc = { kind: 'etc_base', name: ETC_BASE_NAME, size: bytes.length, md5: createHash('md5').update(bytes).digest('hex') };
  assert.equal((await call(s, '가', { action: 'asset_sessions', files: [desc] })).status, 403);
  assert.equal((await call(s, '가', { action: 'etc_base_info' })).status, 403);
  assert.equal(await (await call(s, '관리자', { action: 'etc_base_info' })).json(), null);
  assert.equal((await call(s, '관리자', { action: 'asset_sessions', files: [{ ...desc, name: 'other.db' }] })).status, 400);
  assert.equal((await call(s, '관리자', { action: 'asset_sessions', files: [{ ...desc, name: 'x.exe' }] })).status, 400);
  assert.equal((await call(s, '관리자', { action: 'asset_sessions', files: [desc, { kind: 'installer', name: 'KSA_Uploader.exe', size: 1, md5: 'a'.repeat(32) }] })).status, 400);
  const big = { ...desc, size: 300 * 1024 * 1024 }; // upload_rules max_file_bytes(200 MB) 넘음
  assert.equal((await call(s, '관리자', { action: 'asset_sessions', files: [big] })).status, 413);
  const res = await call(s, '관리자', { action: 'asset_sessions', files: [desc] });
  assert.equal(res.status, 200);
  const [{ url }] = ((await res.json()) as { results: { url: string }[] }).results;
  const up = await s.handler(new Request('https://x.test/', {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.tokens['관리자']}`, 'X-Action': 'asset_chunk', 'X-Upload-Url': url, 'X-Chunk-Start': '0', 'X-Total-Size': String(bytes.length) },
    body: bytes,
  }));
  assert.equal(up.status, 200);
  const storage = makeDriveStorage(s.e, s.fetchFn);
  const folder = await storage.findPath(etcBaseDir());
  assert.ok(folder && (await storage.findFile(folder, ETC_BASE_NAME))?.size === 20);
  const info = (await (await call(s, '관리자', { action: 'etc_base_info' })).json()) as { name: string; size: number };
  assert.deepEqual([info.name, info.size], [ETC_BASE_NAME, 20]);
});

// ---- 32차 이전 ETC 들여오기 ----
async function chunk(s: Setup, url: string, bytes: Uint8Array<ArrayBuffer>): Promise<Response> {
  return s.handler(new Request('https://x.test/', {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.tokens['관리자']}`, 'X-Action': 'asset_chunk', 'X-Upload-Url': url, 'X-Chunk-Start': '0', 'X-Total-Size': String(bytes.length) },
    body: bytes,
  }));
}
const md5Of = (b: Uint8Array) => createHash('md5').update(b).digest('hex');

test('etc_import_upload: 관리자만, 이름 모양·날짜 검사, ETC/{날짜}_ETC/로, create_only(다르면 skip+differs, 같으면 skip, 덮지 않음)', async (t) => {
  const s = await setup(t);
  const a = Uint8Array.from([1, 2, 3]), b = Uint8Array.from([4, 5, 6, 7]);
  const desc = (name: string, bytes: Uint8Array) => ({ kind: 'etc_import', name, size: bytes.length, md5: md5Of(bytes) });
  const sessions = (who: string, files: unknown[]) => call(s, who, { action: 'asset_sessions', files });
  assert.equal((await sessions('가', [desc('20261101_가_etc.db', a)])).status, 403);
  for (const name of ['20991231_가_etc.db', '20261101_가.db', '2026110_가_etc.db', '20261301_가_etc.db', '20261101__etc.db.txt', '20261101_가_ETC.db']) {
    assert.equal((await sessions('관리자', [desc(name, a)])).status, 400, name);
  }
  assert.equal((await sessions('관리자', [desc('20261101_가_etc.db', a), { kind: 'etc_base', name: ETC_BASE_NAME, size: 1, md5: 'a'.repeat(32) }])).status, 400);

  const res = await sessions('관리자', [desc('20261101_가_etc.db', a), desc('20261102_나_etc.db', b)]);
  assert.equal(res.status, 200);
  const { results } = (await res.json()) as { results: { name: string; url: string }[] };
  for (const [i, bytes] of [a, b].entries()) assert.equal((await chunk(s, results[i].url, bytes)).status, 200);
  const storage = makeDriveStorage(s.e, s.fetchFn);
  const f1 = await storage.findFile((await storage.findPath([ROOT, 'ETC', '20261101_ETC']))!, '20261101_가_etc.db');
  const f2 = await storage.findFile((await storage.findPath([ROOT, 'ETC', '20261102_ETC']))!, '20261102_나_etc.db');
  assert.deepEqual([f1?.md5, f2?.md5], [md5Of(a), md5Of(b)]);

  // 다시: 같은 내용 = skip, 다른 내용 = skip + differs(create_only를 안 보내도 늘), Drive 파일은 그대로
  const again = await (await sessions('관리자', [desc('20261101_가_etc.db', a), desc('20261102_나_etc.db', a)])).json();
  assert.deepEqual(again.results, [{ name: '20261101_가_etc.db', skip: true }, { name: '20261102_나_etc.db', skip: true, differs: true }]);
  const f2b = await storage.findFile((await storage.findPath([ROOT, 'ETC', '20261102_ETC']))!, '20261102_나_etc.db');
  assert.equal(f2b?.md5, md5Of(b));
});

test('etc_import_check: 관리자만, 날짜마다 앱이 올린 *_etc.db + 병합 상태, 날짜 목록 검사', async (t) => {
  const s = await setup(t);
  const a = Uint8Array.from([1, 2, 3]);
  const res = await call(s, '관리자', { action: 'asset_sessions', files: [{ kind: 'etc_import', name: '20261101_가_etc.db', size: 3, md5: md5Of(a) }] });
  await chunk(s, ((await res.json()) as { results: { url: string }[] }).results[0].url, a);
  await s.pg.query("insert into etc_merges (day, status) values ('2026-11-01', '완료')");
  assert.equal((await call(s, '가', { action: 'etc_import_check', days: ['2026-11-01'] })).status, 403);
  for (const days of [[], ['2026-11-01', '2026-11-01'], ['2099-01-01'], '2026-11-01', [null], Array.from({ length: 121 }, (_, i) => `2026-0${1 + Math.floor(i / 28)}-${String(1 + (i % 28)).padStart(2, '0')}`)]) {
    assert.equal((await call(s, '관리자', { action: 'etc_import_check', days })).status, 400, JSON.stringify(days).slice(0, 40));
  }
  const body = await (await call(s, '관리자', { action: 'etc_import_check', days: ['2026-11-02', '2026-11-01'] })).json();
  assert.deepEqual(body['2026-11-01'].files, [{ name: '20261101_가_etc.db', md5: md5Of(a), size: 3 }]);
  assert.equal(body['2026-11-01'].merge.status, '완료');
  assert.deepEqual(body['2026-11-02'], { files: [], merge: { day: '2026-11-02', all_in: false, status: null } });
});

test('etc_import_merge: 관리자만, 날마다 대기(새 seq) + dispatch 한 번 {from, to}, 실패면 전부 실패·502, GitHub 없으면 503', async (t) => {
  const s = await setup(t);
  const days = ['2026-11-03', '2026-11-01'];
  assert.equal((await call(s, '가', { action: 'etc_import_merge', days })).status, 403);
  assert.equal(s.etc.length, 0);
  assert.equal((await call(s, '관리자', { action: 'etc_import_merge', days: ['2026-11-01', 'x'] })).status, 400);
  await s.pg.query("insert into etc_merges (day, status, seq) values ('2026-11-03', '완료', 4)");
  const r = await call(s, '관리자', { action: 'etc_import_merge', days });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, from: '2026-11-01', to: '2026-11-03' });
  assert.deepEqual(s.etc, [{ from: '2026-11-01', to: '2026-11-03' }]);
  const rows = (await s.pg.query('select day::text as d, status, seq::int as seq from etc_merges order by day')) as unknown[];
  assert.deepEqual(rows, [{ d: '2026-11-01', status: '대기', seq: 1 }, { d: '2026-11-03', status: '대기', seq: 5 }]);
  const st = await (await call(s, '가', { action: 'etc_merge_statuses', days })).json();
  assert.deepEqual(st.map((x: { day: string; status: string }) => [x.day, x.status]), [['2026-11-01', '대기'], ['2026-11-03', '대기']]);

  // 12-09 긴급: 업로더 v48·v49엔 비워 보낸다(자동 받기가 안 올린 사람 etc.db를 덮어쓰지 않게) — 다른 판·웹은 그대로
  const asUploader = async (v: string) => (await s.handler(new Request('https://x.test/', { method: 'POST',
    headers: { Authorization: `Bearer ${s.tokens['가']}`, 'X-Uploader-Version': v }, body: JSON.stringify({ action: 'etc_merge_statuses', days }) }))).json();
  assert.deepEqual(await asUploader('48'), []);
  assert.deepEqual(await asUploader('49'), []);
  assert.equal((await asUploader('50')).length, 2);

  const bad = await setup(t, { status: 500 });
  assert.equal((await call(bad, '관리자', { action: 'etc_import_merge', days })).status, 502);
  const failed = (await bad.pg.query('select status, error from etc_merges order by day')) as unknown[];
  assert.deepEqual(failed, [{ status: '실패', error: 'dispatch_failed' }, { status: '실패', error: 'dispatch_failed' }]);

  const off = await setup(t, { github: false });
  assert.equal((await call(off, '관리자', { action: 'etc_import_merge', days })).status, 503);
});

test('road_control_info/get: 고른 날의 N1_road_control_v{그날}_all.zip(그날 새 건만 — 96차), 없으면 null/404, 날짜 검사', async (t) => {
  const s = await setup(t);
  assert.equal(await (await call(s, '가', { action: 'road_control_info', day: '2026-11-04' })).json(), null);
  assert.equal((await call(s, '가', { action: 'road_control_get', day: '2026-11-04' })).status, 404);
  const bytes = new Uint8Array([0x50, 0x4b, 3, 4, 9]);
  s.drive.seedFolder('r', ROOT, 'root');
  s.drive.seedFolder('e', 'ETC', 'r');
  s.drive.seedFolder('g', '공사정보', 'e');
  s.drive.seedFile('j', 'N1_road_control_v20261104_all.geojson', 'g', { bytes: new Uint8Array([1]) });
  s.drive.seedFile('z0', 'N1_road_control_v20261103_all.zip', 'g', { bytes: new Uint8Array([2]) });
  s.drive.seedFile('z1', 'N1_road_control_v20261104_all.zip', 'g', { bytes });
  s.drive.seedFile('m', 'road_control_master.geojson', 'g', { bytes: new Uint8Array([4]) });
  s.drive.seedFile('ids', 'road_control_ids.json', 'g', { bytes: new Uint8Array([3]) });
  assert.deepEqual(await (await call(s, '가', { action: 'road_control_info', day: '2026-11-04' })).json(),
    { name: 'N1_road_control_v20261104_all.zip', size: bytes.length });
  const r = await call(s, '가', { action: 'road_control_get', day: '2026-11-04' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Content-Type'), 'application/zip');
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), bytes);
  // 그날 파일이 없으면(다른 날 것이 있어도) 없음 — 누적본·다른 날로 대신하지 않는다
  assert.equal(await (await call(s, '가', { action: 'road_control_info', day: DAY })).json(), null);
  assert.equal((await call(s, '가', { action: 'road_control_get', day: '2026-11-02' })).status, 404);
  assert.equal((await call(s, '가', { action: 'road_control_info', day: '2026-13-01' })).status, 400);
  // 121차: 새 이름 N1_road_control_{그날}.zip이 있으면 그것 먼저(옛 이름은 그 전 날용)
  const nb = new Uint8Array([0x50, 0x4b, 3, 4, 7, 7]);
  s.drive.seedFile('z2', 'N1_road_control_20261104.zip', 'g', { bytes: nb });
  assert.deepEqual(await (await call(s, '가', { action: 'road_control_info', day: '2026-11-04' })).json(),
    { name: 'N1_road_control_20261104.zip', size: nb.length });
  assert.deepEqual(new Uint8Array(await (await call(s, '가', { action: 'road_control_get', day: '2026-11-04' })).arrayBuffer()), nb);
});

test('b94_no_plan: 투입 계획표에 이름은 있는데 그날 칸이 없는 조사자는 "전원 제출"에서 빠진다(ETC·계산), 화면 목록', async (t) => {
  const s = await setup(t);
  const [{ id }] = (await s.pg.query("select id from cities where name = '테스트시'")) as { id: number }[];
  const other = '2026-01-02';
  // 나 = 계획표에 있지만 오늘 칸 없음, 가 = 오늘 칸 있음
  await s.pg.query("insert into work_schedule (city_id, name, day, kind) values ($1, '나', $2::date, 'alley'), ($1, '가', $3::date, 'main')", [id, other, DAY]);
  assert.deepEqual(await (await call(s, '가', { action: 'no_plan_today' })).json(), ['나']);
  await call(s, '가', { action: 'skip_today' }); // 가만 냄 → 나는 계획 없음이라 전원
  assert.deepEqual(s.etc, [{ day: DAY }]);
  const [{ n }] = (await s.pg.query("select count(*)::int as n from compute_runs where day = $1::date", [DAY])) as { n: number }[];
  assert.equal(n, 1); // 계산도 같은 "전원"
  const [{ sub }] = (await s.pg.query("select count(*)::int as sub from submissions where day = $1::date and name = '나'", [DAY])) as { sub: number }[];
  assert.equal(sub, 0); // 행은 안 쓴다(계획표를 고치면 따라간다)
});

test('b94_no_plan_absent_from_schedule_still_waits: 계획표에 이름이 아예 없는 사람은 예전처럼 기다린다', async (t) => {
  const s = await setup(t);
  const [{ id }] = (await s.pg.query("select id from cities where name = '테스트시'")) as { id: number }[];
  await s.pg.query("insert into work_schedule (city_id, name, day, kind) values ($1, '가', $2::date, 'main')", [id, DAY]);
  assert.deepEqual(await (await call(s, '가', { action: 'no_plan_today' })).json(), []);
  await call(s, '가', { action: 'skip_today' });
  assert.deepEqual(s.etc, []); // 나(계획표에 없음)를 기다린다
});

test('b97_upload_city: 도시 탭 [조사DB 올리기]가 그 조사자의 도시를 적고, complete용 md5는 그 도시 _link.dat md5', async (t) => {
  const s = await setup(t);
  const [{ id: raw }] = (await s.pg.query("select id from cities where name = '테스트시'")) as { id: number }[];
  const id = Number(raw);
  await s.pg.query("update cities set network_md5 = $1 where id = $2", ['AB'.repeat(16), id]);
  assert.equal((await call(s, '가', { action: 'upload_city', city_id: id })).status, 200);
  const [{ md5, other }] = (await s.pg.query("select upload_city_md5('가', $1::date) as md5, upload_city_md5('가', '2026-01-02'::date) as other", [DAY])) as { md5: string; other: string | null }[];
  assert.equal(md5, 'ab'.repeat(16));
  assert.equal(other, null); // 다른 날(지난 날 다시 올리기)엔 오늘 고른 도시를 쓰지 않는다
  assert.equal((await call(s, '가', { action: 'upload_city', city_id: id, name: '나' })).status, 403); // 조사자는 남의 도시를 못 적는다
  assert.equal((await call(s, '관리자', { action: 'upload_city', city_id: id, name: '나' })).status, 200); // 관리자 대신 처리
  assert.equal((await call(s, '관리자', { action: 'upload_city', city_id: id, name: '관리자' })).status, 403); // 조사자만
  assert.equal((await call(s, '가', { action: 'upload_city', city_id: 999999 })).status, 404);
  assert.equal((await call(s, '가', { action: 'upload_city' })).status, 400);
});
