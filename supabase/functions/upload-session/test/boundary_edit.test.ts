// 16차 바운더리 편집(실제 PGlite + FakeDrive): boundary_delete · boundary_delete_kind · boundary_rename.
// (도시, bid)로 묶인 것(boundaries·counted_links·assign_runs items/prev)이 같이 지워지거나 이름이 바뀌는지, KPI가 줄어드는지,
// 지운 bid가 든 배분 run을 되돌려도 되는지, 관리자만인지, 이름 규칙·겹침, Drive txt 이름, 웹훅.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache, type FetchFn } from '../google_token.ts';
import { makeDriveStorage, type Storage } from '../drive.ts';
import { boundaryDir, mainBoundaryDir } from '../paths.ts';
import { newBidArg } from '../actions/boundary_edit.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const NOW = new Date('2026-11-05T09:00:00Z');
const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);
const CITY = '편집시';

type Setup = {
  pg: Pg;
  drive: FakeDrive;
  storage: Storage;
  call: (who: 'admin' | 'surveyor', body: Record<string, unknown>) => Promise<Response>;
  cityId: number;
  hits: { body: string }[];
  deferred: Promise<unknown>[];
};

async function setup(t: TestContext): Promise<Setup> {
  resetTokenCache();
  const drive = new FakeDrive();
  const hits: { body: string }[] = [];
  const next: FetchFn = async (url, init) => {
    if (String(url).startsWith('https://hooks.test/')) {
      hits.push({ body: String(init?.body) });
      return new Response('ok');
    }
    return drive.fetch(url, init);
  };
  const pg = await makePg(next);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const deferred: Promise<unknown>[] = [];
  const handler = makeHandler(e, pg.fetch, () => NOW, () => {}, { defer: (p) => deferred.push(p), sleep: async () => {} });
  const tokens = { admin: await tokenFor(e, '배준호', eAdmin), surveyor: await tokenFor(e, '조사자', eSurveyor) };
  const call = (who: 'admin' | 'surveyor', body: Record<string, unknown>) =>
    handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${tokens[who]}` }, body: JSON.stringify(body) }));
  await call('admin', { action: 'me' }); // users 표 채우기
  await call('surveyor', { action: 'me' });
  const cityId = ((await (await call('admin', { action: 'city_create', name: CITY })).json()) as { id: number }).id;

  // B-1 완료(연장 기록), B-2 진행중, B-3 진행예정, M-1 메인 — 센 링크·배분 run 둘(골목·메인)
  for (const [bid, kind, who, status, len, done] of [
    ['B-1', 'alley', '조사자', '완료', 300, 300], ['B-2', 'alley', '조사자', '진행중', 200, 50],
    ['B-3', 'alley', null, '진행예정', 100, 0], ['M-1', 'main', '조사자', '진행중', 400, 100],
  ] as const) {
    await pg.query('insert into boundaries (city_id, bid, kind, polygon, assignee, status_auto, length_m, done_m) values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)',
      [cityId, bid, kind, POLYGON, who, status, len, done]);
  }
  await pg.query(`insert into counted_links (city_id, kind, link_idx, bid, first_day, name, reason) values
    ($1, 'alley', 1, 'B-1', '2026-11-03', '조사자', 'rst'), ($1, 'alley', 2, 'B-2', '2026-11-04', '조사자', 'gps'),
    ($1, 'main', 3, 'M-1', '2026-11-04', '조사자', 'rst')`, [cityId]);
  await pg.query("insert into daily_done (city_id, day, name, done_m, done_boundaries) values ($1, '2026-11-04', '조사자', 350, 1)", [cityId]);
  await pg.query(`insert into assign_runs (city_id, actor, params, prev, items) values
    ($1, '배준호', '{"people":[]}', '{"B-2":{"assignee":null,"week":null},"B-3":{"assignee":"배준호","week":null}}',
     '[{"bid":"B-2","name":"조사자"},{"bid":"B-3","name":"조사자"}]')`, [cityId]);
  const storage = makeDriveStorage(e, drive.fetch, () => {});
  return { pg, drive, storage, call, cityId, hits, deferred };
}

async function bids(pg: Pg, table: string, cityId: number): Promise<string[]> {
  return ((await pg.query(`select bid from ${table} where city_id = $1 order by bid`, [cityId])) as { bid: string }[]).map((r) => r.bid);
}

async function run(pg: Pg, cityId: number): Promise<{ items: unknown; prev: unknown }> {
  const [r] = (await pg.query('select items, prev from assign_runs where city_id = $1', [cityId])) as { items: unknown; prev: unknown }[];
  return r;
}

async function overviewRow(s: Setup): Promise<{ total_m: number; done_m: number; counts: Record<string, number> }> {
  const ov = (await (await s.call('admin', { action: 'overview', polygons: false })).json()) as { rows: { id: number; total_m: number; done_m: number; counts: Record<string, number> }[] };
  return ov.rows.find((r) => r.id === s.cityId)!;
}

async function seedTxt(s: Setup, dir: string[], names: string[]): Promise<void> {
  const parent = await s.storage.ensurePath(dir);
  for (const n of names) s.drive.seedFile(`f-${n}-${Math.random()}`, n, parent, { content: 'x' });
}

async function txtNames(s: Setup, dir: string[]): Promise<string[]> {
  const folder = await s.storage.findPath(dir);
  return folder ? [...(await s.storage.listTree(folder)).keys()].sort() : [];
}

test('delete_one_removes_keyed_rows_kpi_drops_history_kept', async (t) => {
  const s = await setup(t);
  const before = await overviewRow(s);
  const res = await s.call('admin', { action: 'boundary_delete', city_id: s.cityId, bids: ['B-1', 'NOPE'] });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { deleted: 1, bids: ['B-1'] });
  assert.deepEqual(await bids(s.pg, 'boundaries', s.cityId), ['B-2', 'B-3', 'M-1']);
  assert.deepEqual(await bids(s.pg, 'counted_links', s.cityId), ['B-2', 'M-1']);
  const after = await overviewRow(s);
  assert.equal(after.total_m, before.total_m - 300);
  assert.equal(after.done_m, before.done_m - 300);
  assert.equal(after.counts['완료'], before.counts['완료'] - 1);
  // 조사자·날짜 단위 기록은 지난 기록이라 그대로
  assert.equal(((await s.pg.query('select count(*)::int as n from daily_done where city_id = $1', [s.cityId])) as { n: number }[])[0].n, 1);
});

test('delete_kind_needs_city_name_and_removes_only_that_kind', async (t) => {
  const s = await setup(t);
  const bad = await s.call('admin', { action: 'boundary_delete_kind', city_id: s.cityId, kind: 'alley', confirm_name: '다른시' });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bids(s.pg, 'boundaries', s.cityId), ['B-1', 'B-2', 'B-3', 'M-1']);

  const res = await s.call('admin', { action: 'boundary_delete_kind', city_id: s.cityId, kind: 'alley', confirm_name: CITY.normalize('NFD') });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { deleted: 3, bids: ['B-1', 'B-2', 'B-3'] });
  assert.deepEqual(await bids(s.pg, 'boundaries', s.cityId), ['M-1']);
  assert.deepEqual(await bids(s.pg, 'counted_links', s.cityId), ['M-1']);
  assert.deepEqual(await run(s.pg, s.cityId), { items: [], prev: {} });
  const ov = await overviewRow(s);
  assert.equal(ov.counts['완료'] + ov.counts['진행중'] + ov.counts['진행예정'], 1);

  assert.equal((await s.call('admin', { action: 'boundary_delete_kind', city_id: s.cityId, kind: 'x', confirm_name: CITY })).status, 400);
  assert.equal((await s.call('admin', { action: 'boundary_delete_kind', city_id: 99999, kind: 'main', confirm_name: CITY })).status, 404);
});

test('undo_after_deleting_a_bid_in_the_run_skips_it', async (t) => {
  const s = await setup(t);
  await s.call('admin', { action: 'boundary_delete', city_id: s.cityId, bids: ['B-2'] });
  assert.deepEqual(await run(s.pg, s.cityId), { items: [{ bid: 'B-3', name: '조사자' }], prev: { 'B-3': { assignee: '배준호', week: null } } });
  // B-3은 지금 미배정(이름이 run과 달라) — 조사자로 맞춰 둬야 되돌리기 대상
  await s.pg.query("update boundaries set assignee = '조사자' where city_id = $1 and bid = 'B-3'", [s.cityId]);
  const res = await s.call('admin', { action: 'assign_undo', city_id: s.cityId });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { restored: 1, skipped: 0 });
  const [b3] = (await s.pg.query("select assignee from boundaries where city_id = $1 and bid = 'B-3'", [s.cityId])) as { assignee: string }[];
  assert.equal(b3.assignee, '배준호');
});

test('surveyor_gets_403_and_nothing_changes', async (t) => {
  const s = await setup(t);
  assert.equal((await s.call('surveyor', { action: 'boundary_delete', city_id: s.cityId, bids: ['B-1'] })).status, 403);
  assert.equal((await s.call('surveyor', { action: 'boundary_delete_kind', city_id: s.cityId, kind: 'alley', confirm_name: CITY })).status, 403);
  assert.equal((await s.call('surveyor', { action: 'boundary_rename', city_id: s.cityId, bid: 'B-1', new_bid: 'B-9' })).status, 403);
  assert.deepEqual(await bids(s.pg, 'boundaries', s.cityId), ['B-1', 'B-2', 'B-3', 'M-1']);
});

test('rename_moves_every_keyed_row_and_keeps_status_assignee_dates', async (t) => {
  const s = await setup(t);
  await s.pg.query("update boundaries set note = '메모', start_manual = '2026-11-01', start_manual_at = now() where city_id = $1 and bid = 'B-2'", [s.cityId]);
  const before = (await (await s.call('admin', { action: 'dashboard', city_id: s.cityId, polygons: false })).json()) as { boundaries: Record<string, unknown>[] };
  const old = before.boundaries.find((b) => b.bid === 'B-2')!;

  const res = await s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid: 'B-2', new_bid: 'B-20' });
  assert.equal(res.status, 200);
  const row = (await res.json()) as Record<string, unknown>;
  assert.equal(row.bid, 'B-20');
  assert.equal(row.renamed_from, 'B-2');
  for (const k of ['assignee', 'status', 'done_m', 'start_date', 'start_kind', 'note', 'length_m', 'kind']) assert.deepEqual(row[k], old[k], k);

  assert.deepEqual(await bids(s.pg, 'boundaries', s.cityId), ['B-1', 'B-20', 'B-3', 'M-1']);
  assert.deepEqual(await bids(s.pg, 'counted_links', s.cityId), ['B-1', 'B-20', 'M-1']);
  assert.deepEqual(await run(s.pg, s.cityId), {
    items: [{ bid: 'B-20', name: '조사자' }, { bid: 'B-3', name: '조사자' }],
    prev: { 'B-20': { assignee: null, week: null }, 'B-3': { assignee: '배준호', week: null } },
  });
  // 되돌리기가 새 이름으로 그대로 — B-20 조사자 → null
  assert.deepEqual(await (await s.call('admin', { action: 'assign_undo', city_id: s.cityId })).json(), { restored: 1, skipped: 1 });
  const [b] = (await s.pg.query("select assignee from boundaries where city_id = $1 and bid = 'B-20'", [s.cityId])) as { assignee: string | null }[];
  assert.equal(b.assignee, null);
});

test('rename_validation_and_conflicts', async (t) => {
  const s = await setup(t);
  const rename = (bid: string, new_bid: unknown) => s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid, new_bid });
  assert.equal((await rename('B-1', 'B-2')).status, 409); // 다른 바운더리 이름
  assert.equal((await rename('B-1', 'b-2')).status, 409); // 대소문자만 다름
  assert.equal((await rename('B-1', 'M-1')).status, 400); // 골목에 'M-' — 접두어 규칙이 먼저(메인 bid와 겹칠 수가 없다)
  assert.equal((await rename('B-1', 'M-9')).status, 400); // 골목에 'M-'
  assert.equal((await rename('M-1', 'X-1')).status, 400); // 메인인데 'M-' 없음
  for (const bad of ['', ' B', 'B ', 'a/b', 'x'.repeat(61), 'CON', 7, null]) assert.equal((await rename('B-1', bad)).status, 400, String(bad));
  assert.equal((await rename('NOPE', 'B-9')).status, 404);
  const same = await rename('B-1', 'B-1');
  assert.equal(same.status, 200);
  assert.equal(((await same.json()) as { bid: string }).bid, 'B-1');
  const caseOnly = await rename('B-1', 'b-1'); // 자기 자신의 대소문자만 바꾸기는 된다
  assert.equal(caseOnly.status, 200);
  assert.deepEqual(await bids(s.pg, 'boundaries', s.cityId), ['B-2', 'B-3', 'M-1', 'b-1']);
});

test('rename_moves_drive_txt_and_trashes_stale_twin', async (t) => {
  const s = await setup(t);
  const alleyTxt = [...boundaryDir(CITY), 'txt'];
  const mainTxt = [...mainBoundaryDir(CITY), 'txt'];
  await seedTxt(s, alleyTxt, ['B-2.txt', 'b-20.txt', 'B-3.txt']); // b-20.txt = 지운 바운더리가 남긴 것
  await seedTxt(s, mainTxt, ['1.txt']);

  const r1 = (await (await s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid: 'B-2', new_bid: 'B-20' })).json()) as { drive_ok: boolean };
  assert.equal(r1.drive_ok, true);
  assert.deepEqual(await txtNames(s, alleyTxt), ['B-20.txt', 'B-3.txt']);

  const r2 = (await (await s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid: 'M-1', new_bid: 'M-7' })).json()) as { drive_ok: boolean };
  assert.equal(r2.drive_ok, true);
  assert.deepEqual(await txtNames(s, mainTxt), ['7.txt']); // txtName 규칙 — 메인은 'M-'를 뗀다

  s.drive.failRenames = true;
  const r3 = await s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid: 'B-3', new_bid: 'B-30' });
  assert.equal(r3.status, 200); // DB는 바뀌었다 — Drive만 실패
  assert.equal(((await r3.json()) as { drive_ok: boolean }).drive_ok, false);
  assert.deepEqual(await bids(s.pg, 'boundaries', s.cityId), ['B-1', 'B-20', 'B-30', 'M-7']);
});

test('webhooks_for_rename_and_delete', async (t) => {
  const s = await setup(t);
  await s.call('admin', { action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/x', events: ['boundary.changed', 'boundaries.changed'] });
  await s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid: 'B-1', new_bid: 'B-10' });
  await s.call('admin', { action: 'boundary_delete', city_id: s.cityId, bids: ['B-2'] });
  await s.call('admin', { action: 'boundary_delete', city_id: s.cityId, bids: ['NOPE'] }); // 지운 게 없으면 안 보낸다
  await Promise.all(s.deferred);
  const bodies = s.hits.map((h) => JSON.parse(h.body) as Record<string, unknown>);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].event, 'boundary.changed');
  assert.equal(bodies[0].renamed_from, 'B-1');
  assert.equal((bodies[0].boundary as { bid: string }).bid, 'B-10');
  assert.equal(bodies[1].event, 'boundaries.changed');
  assert.deepEqual(bodies[1].deleted, ['B-2']);
  assert.deepEqual(bodies[1].boundaries, []);
});

test('new_bid_arg_rules', () => {
  assert.equal(newBidArg('ZD_001'), 'ZD_001');
  assert.equal(newBidArg('구역-1'), '구역-1');
  for (const bad of ['', ' a', 'a ', 'a\\b', 'a:b', 'x'.repeat(61), 'nul', 'é']) assert.throws(() => newBidArg(bad), String(bad));
});

// ---- 리뷰 1차 ----
test('i1_city_row_locked_and_parallel_case_variant_renames_conflict', async (t) => {
  const s = await setup(t);
  for (const fn of ['boundary_purge', 'app_boundary_rename']) {
    const [{ src }] = (await s.pg.query('select prosrc as src from pg_proc where proname = $1', [fn])) as { src: string }[];
    assert.match(src, /perform 1 from public\.cities where id = p_city for no key update/, fn);
  }
  const [{ src: kindSrc }] = (await s.pg.query("select prosrc as src from pg_proc where proname = 'app_boundary_delete_kind'")) as { src: string }[];
  assert.match(kindSrc, /for no key update/); // 리뷰 N1: cities를 참조하는 FK 삽입(다른 표)을 막지 않는 수준
  // PGlite는 연결 하나라 진짜 동시 실행은 못 만든다 — 같이 보내도 하나는 409, 대소문자 쌍둥이·500 없음
  const [a, b] = await Promise.all([
    s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid: 'B-1', new_bid: 'X-1' }),
    s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid: 'B-2', new_bid: 'x-1' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const low = (await bids(s.pg, 'boundaries', s.cityId)).filter((x) => x.toLowerCase() === 'x-1');
  assert.equal(low.length, 1);
});

test('compute_running_blocks_edits_until_finished_or_stale', async (t) => {
  const s = await setup(t);
  const [{ id }] = (await s.pg.query("insert into compute_runs (day, reason, status) values ('2026-11-05', 'manual', 'running') returning id")) as { id: number }[];
  const tries = () => Promise.all([
    s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid: 'B-1', new_bid: 'B-9' }),
    s.call('admin', { action: 'boundary_delete', city_id: s.cityId, bids: ['B-2'] }),
    s.call('admin', { action: 'boundary_delete_kind', city_id: s.cityId, kind: 'main', confirm_name: CITY }),
  ]);
  for (const r of await tries()) {
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: 'compute_running' });
  }
  await s.pg.query("update compute_runs set status = 'queued', requested_at = now() - interval '4 hours' where id = $1", [id]);
  for (const r of await tries()) assert.equal(r.status, 200); // 3시간 넘게 멈춘 run은 막지 않는다
  await s.pg.query("update compute_runs set status = 'ok', requested_at = now() where id = $1", [id]);
  assert.equal((await s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid: 'B-9', new_bid: 'B-8' })).status, 200);
});

test('m4_main_bid_needs_a_name_after_single_prefix', async (t) => {
  const s = await setup(t);
  for (const bad of ['M-', 'M-M-1']) {
    assert.throws(() => newBidArg(bad), bad);
    await assert.rejects(s.pg.query('select app_boundary_rename($1, $2, $3, $4)', ['배준호', s.cityId, 'M-1', bad]), /bad_request/, bad);
  }
});

test('m5_non_array_bids_is_bad_request', async (t) => {
  const s = await setup(t);
  await assert.rejects(s.pg.query(`select app_boundary_delete('배준호', $1, '"x"'::jsonb)`, [s.cityId]), /bad_request/);
});

test('n2_same_name_save_is_noop_even_if_old_name_breaks_rules', async (t) => {
  const s = await setup(t);
  await s.pg.query("insert into boundaries (city_id, bid, kind, polygon) values ($1, 'M-M-3', 'main', $2::jsonb)", [s.cityId, POLYGON]);
  const res = await s.call('admin', { action: 'boundary_rename', city_id: s.cityId, bid: 'M-M-3', new_bid: 'M-M-3' });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { bid: string }).bid, 'M-M-3');
  const [r] = (await s.pg.query('select app_boundary_rename($1, $2, $3, $3) as r', ['배준호', s.cityId, 'M-M-3'])) as { r: { bid: string } }[];
  assert.equal(r.r.bid, 'M-M-3');
});
