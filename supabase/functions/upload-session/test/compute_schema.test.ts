// Plan 4 T1: 날짜 "마지막 행동이 최종"(v_boundaries) + 계산용 스키마. SQL 직접(PGlite).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import { makePg, type Pg } from './pg.ts';

const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);

async function setup(t: TestContext): Promise<{ pg: Pg; cityId: number }> {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query("insert into users (name, pin_entry, is_admin) values ('관리자', 'x', true)");
  const [{ id }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  return { pg, cityId: id };
}

async function insertB(pg: Pg, cityId: number, extra: Record<string, unknown>): Promise<void> {
  const cols: Record<string, unknown> = { status_auto: '진행중', ...extra };
  const keys = Object.keys(cols);
  await pg.query(
    `insert into boundaries (city_id, bid, polygon${keys.map((k) => ', ' + k).join('')})
     values ($1, 'B1', $2::jsonb${keys.map((_, i) => `, $${i + 3}`).join('')})`,
    [cityId, POLYGON, ...keys.map((k) => cols[k])],
  );
}

type Row = { start_date: string | null; start_kind: string | null; end_date: string | null; end_kind: string | null };
async function view(pg: Pg, cityId: number): Promise<Row> {
  const [r] = (await pg.query(
    `select start_date::text, start_kind, end_date::text, end_kind from v_boundaries where city_id = $1 and bid = 'B1'`,
    [cityId],
  )) as Row[];
  return r;
}

const T0 = '2026-10-01T00:00:00Z';
const T1 = '2026-10-02T00:00:00Z';
const T2 = '2026-10-03T00:00:00Z';

test('dates_last_action_wins_manual_after_auto: 자동 뒤 수동 → 수동·수정됨', async (t) => {
  const { pg, cityId } = await setup(t);
  await insertB(pg, cityId, {
    start_auto: '2026-10-01', start_auto_at: T1, start_flag: '자동', start_manual: '2026-10-05', start_manual_at: T2,
    end_auto: '2026-10-10', end_auto_at: T1, end_flag: '자동', end_manual: '2026-10-12', end_manual_at: T2,
  });
  assert.deepEqual(await view(pg, cityId), { start_date: '2026-10-05', start_kind: '수정됨', end_date: '2026-10-12', end_kind: '수정됨' });
});

test('dates_last_action_wins_auto_after_manual: 수동 뒤 자동 값 변경 → 자동', async (t) => {
  const { pg, cityId } = await setup(t);
  await insertB(pg, cityId, {
    start_manual: '2026-10-05', start_manual_at: T1, start_auto: '2026-10-02', start_auto_at: T2, start_flag: '자동',
    end_manual: '2026-10-12', end_manual_at: T1, end_auto: '2026-10-11', end_auto_at: T2, end_flag: '자동',
  });
  assert.deepEqual(await view(pg, cityId), { start_date: '2026-10-02', start_kind: '자동', end_date: '2026-10-11', end_kind: '자동' });
});

test('dates_last_action_wins_auto_unchanged_keeps_manual: 자동 at이 수동보다 이르면 수동 유지 (at 비교만)', async (t) => {
  const { pg, cityId } = await setup(t);
  await insertB(pg, cityId, { start_auto: '2026-10-01', start_auto_at: T0, start_flag: '자동', start_manual: '2026-10-05', start_manual_at: T1 });
  // 계산이 같은 자동 값을 다시 써도 at은 그대로(Task 2 RPC 몫) — 값만 다시 써서 수동이 그대로 이기는지 본다.
  await pg.query("update boundaries set start_auto = '2026-10-01' where city_id = $1", [cityId]);
  const r = await view(pg, cityId);
  assert.equal(r.start_date, '2026-10-05');
  assert.equal(r.start_kind, '수정됨');
});

test('no_at_keeps_old_rule: at이 모두 없으면 예전처럼 수동 우선', async (t) => {
  const { pg, cityId } = await setup(t);
  await insertB(pg, cityId, { start_auto: '2026-10-01', start_flag: '자동', start_manual: '2026-10-05', end_auto: '2026-10-09', end_flag: '자동' });
  assert.deepEqual(await view(pg, cityId), { start_date: '2026-10-05', start_kind: '수정됨', end_date: '2026-10-09', end_kind: '자동' });
});

test('manual_clear_counts_as_action: 수동 날짜를 지워도 *_manual_at = now(), 표시는 자동 값', async (t) => {
  const { pg, cityId } = await setup(t);
  await insertB(pg, cityId, { start_auto: '2026-10-01', start_auto_at: T0, start_flag: '자동', start_manual: '2026-10-05', start_manual_at: T1 });
  await pg.query("select app_set_dates('관리자', $1, 'B1', 'start', null)", [cityId]);
  const [{ cleared }] = (await pg.query(
    `select start_manual is null and start_manual_at > $2::timestamptz as cleared from boundaries where city_id = $1`,
    [cityId, T1],
  )) as { cleared: boolean }[];
  assert.equal(cleared, true);
  assert.deepEqual(await view(pg, cityId), { start_date: '2026-10-01', start_kind: '자동', end_date: null, end_kind: null });

  // 완료 처리가 채운 날짜를 되돌리기로 지우는 것도 행동.
  await pg.query("select app_set_manual_done('관리자', $1, 'B1', true, '2026-10-20')", [cityId]);
  const [a] = (await pg.query('select end_manual::text, end_manual_at from boundaries where city_id = $1', [cityId])) as {
    end_manual: string; end_manual_at: Date;
  }[];
  assert.equal(a.end_manual, '2026-10-20');
  assert.ok(a.end_manual_at);
  await pg.query('update boundaries set end_manual_at = $2 where city_id = $1', [cityId, T0]);
  await pg.query("select app_set_manual_done('관리자', $1, 'B1', false, '2026-10-20')", [cityId]);
  const [{ ok }] = (await pg.query(
    `select end_manual is null and end_manual_at > $2::timestamptz as ok from boundaries where city_id = $1`,
    [cityId, T0],
  )) as { ok: boolean }[];
  assert.equal(ok, true);
});

test('counted_links_pk_unique: (도시, 종류, 링크) 당 한 번', async (t) => {
  const { pg, cityId } = await setup(t);
  const ins = (kind: string) =>
    pg.query(`insert into counted_links (city_id, kind, link_idx, bid, first_day, reason) values ($1, $2, 7, 'B1', '2026-10-01', 'rst')`, [cityId, kind]);
  await ins('alley');
  await ins('main');
  await assert.rejects(ins('alley'), /duplicate key/);
  await assert.rejects(ins('other'), /check constraint/);
});

test('main_calc_default_rst: 도시 메인도로 계산 방식 기본 rst, rst/gps만', async (t) => {
  const { pg, cityId } = await setup(t);
  const [{ main_calc }] = (await pg.query('select main_calc from cities where id = $1', [cityId])) as { main_calc: string }[];
  assert.equal(main_calc, 'rst');
  await pg.query("update cities set main_calc = 'gps' where id = $1", [cityId]);
  await assert.rejects(pg.query("update cities set main_calc = 'x' where id = $1", [cityId]), /check constraint/);
  await pg.query("insert into compute_runs (day, reason, status) values ('2026-10-01', 'manual', 'queued')");
  await assert.rejects(pg.query("insert into compute_runs (day, reason, status) values ('2026-10-01', 'x', 'queued')"), /check constraint/);
});

test('backfill_existing_manual_at: 기존 수동 날짜에 at 채움(완료 처리 시각, 없으면 지금), 바뀌지 않은 자동 값엔 이기고 뒤의 자동 변경엔 진다', async () => {
  // 이 마이그레이션 직전 상태를 만들고 행을 넣은 뒤 이 파일만 돌린다.
  const dir = new URL('../../../migrations/', import.meta.url);
  const THIS = '20261105000100_compute_schema.sql';
  const db = await PGlite.create();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role;');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql') && f < THIS).sort()) {
      await db.exec(readFileSync(new URL(f, dir), 'utf8'));
    }
    const { rows: [{ id }] } = await db.query<{ id: number }>("insert into cities (name) values ('테스트시') returning id");
    await db.query(
      `insert into boundaries (city_id, bid, polygon, status_auto, start_manual, end_manual, manual_at) values
         ($1, 'DONE', $2::jsonb, '진행중', '2026-10-05', '2026-10-06', '2026-10-06T09:00:00Z'),
         ($1, 'HAND', $2::jsonb, '진행중', '2026-10-07', null, null),
         ($1, 'NONE', $2::jsonb, '진행중', null, null, null)`,
      [id, POLYGON],
    );
    await db.exec(readFileSync(new URL(THIS, dir), 'utf8'));
    const { rows } = await db.query<{ bid: string; s: string | null; e: string | null; recent: boolean }>(
      `select bid, start_manual_at::text as s, end_manual_at::text as e, start_manual_at > now() - interval '1 minute' as recent
         from boundaries order by bid`,
    );
    const by = Object.fromEntries(rows.map((r) => [r.bid, r]));
    assert.equal(by.DONE.s, '2026-10-06 09:00:00+00');
    assert.equal(by.DONE.e, '2026-10-06 09:00:00+00');
    assert.equal(by.HAND.recent, true);
    assert.equal(by.HAND.e, null);
    assert.equal(by.NONE.s, null);
    const shown = async () =>
      (await db.query<{ d: string; k: string }>("select start_date::text as d, start_kind as k from v_boundaries where bid = 'DONE'")).rows[0];
    // 예전부터 있던(바뀌지 않은, at 없는) 자동 값에는 백필된 수동이 이긴다.
    await db.query("update boundaries set start_auto = '2026-10-01', start_flag = '자동' where bid = 'DONE'");
    assert.deepEqual(await shown(), { d: '2026-10-05', k: '수정됨' });
    // 배포 뒤 자동 값이 실제로 바뀌면(at = 그때 > 백필) 자동이 이긴다 — 마지막 행동.
    await db.query("update boundaries set start_auto = '2026-10-02', start_auto_at = now() + interval '1 second' where bid = 'DONE'");
    assert.deepEqual(await shown(), { d: '2026-10-02', k: '자동' });
  } finally {
    await db.close();
  }
});

test('dates_check_uses_effective_values: 자동이 이긴 시작일보다 앞인 수동 완료일은 거절', async (t) => {
  const { pg, cityId } = await setup(t);
  // 수동 시작일 10-01(T1)은 자동 10-10(T2)에 밀려 보이는 시작일 = 10-10.
  await insertB(pg, cityId, { start_manual: '2026-10-01', start_manual_at: T1, start_auto: '2026-10-10', start_auto_at: T2, start_flag: '자동' });
  await assert.rejects(pg.query("select app_set_dates('관리자', $1, 'B1', 'end', '2026-10-05')", [cityId]), /bad_request/);
  // 보이는 시작일 이후면 통과
  await pg.query("select app_set_dates('관리자', $1, 'B1', 'end', '2026-10-12')", [cityId]);
  assert.equal((await view(pg, cityId)).end_date, '2026-10-12');
});

test('dates_check_manual_wins_unchanged: 수동이 이긴 경우 검사는 예전과 같다', async (t) => {
  const { pg, cityId } = await setup(t);
  await insertB(pg, cityId, { start_manual: '2026-10-01', start_manual_at: T2, start_auto: '2026-10-10', start_auto_at: T1, start_flag: '자동' });
  await pg.query("select app_set_dates('관리자', $1, 'B1', 'end', '2026-10-05')", [cityId]); // 보이는 시작일 10-01 <= 10-05
  await assert.rejects(pg.query("select app_set_dates('관리자', $1, 'B1', 'end', '2026-09-30')", [cityId]), /bad_request/);
  // 수동 시작일을 완료일 뒤로 → 거절
  await assert.rejects(pg.query("select app_set_dates('관리자', $1, 'B1', 'start', '2026-10-06')", [cityId]), /bad_request/);
});

test('manual_done_future_check_uses_effective_start: 자동이 이긴 미래 시작일이면 완료 처리 거절', async (t) => {
  const { pg, cityId } = await setup(t);
  // 수동 10-01(T1)이 자동 10-25(T2)에 밀림 → 보이는 시작일 10-25 > 오늘 10-20, 완료일 없음 → 거절.
  await insertB(pg, cityId, { start_manual: '2026-10-01', start_manual_at: T1, start_auto: '2026-10-25', start_auto_at: T2, start_flag: '자동' });
  await assert.rejects(pg.query("select app_set_manual_done('관리자', $1, 'B1', true, '2026-10-20')", [cityId]), /bad_request/);
});

test('kind_follows_shown_value: 자동이 이겼지만 자동 값이 비면 수동 날짜가 보이고 kind = 수정됨', async (t) => {
  const { pg, cityId } = await setup(t);
  await insertB(pg, cityId, {
    start_manual: '2026-10-05', start_manual_at: T1, start_auto: null, start_auto_at: T2, start_flag: '자동',
    end_manual: '2026-10-09', end_manual_at: T1, end_auto: null, end_auto_at: T2, end_flag: '자동',
  });
  assert.deepEqual(await view(pg, cityId), { start_date: '2026-10-05', start_kind: '수정됨', end_date: '2026-10-09', end_kind: '수정됨' });
});

test('end_pulls_filled_start_stamps_at: 완료일을 채움 시작일보다 앞으로 당기면 시작일도 당기고 start_manual_at을 찍는다', async (t) => {
  const { pg, cityId } = await setup(t);
  await insertB(pg, cityId, {});
  await pg.query("select app_set_manual_done('관리자', $1, 'B1', true, '2026-10-20')", [cityId]); // 시작·완료 모두 10-20 채움
  await pg.query('update boundaries set start_manual_at = $2, end_manual_at = $2 where city_id = $1', [cityId, T0]);
  await pg.query("select app_set_dates('관리자', $1, 'B1', 'end', '2026-10-15')", [cityId]);
  const [r] = (await pg.query(
    `select start_manual::text as s, end_manual::text as e, start_manual_at > $2::timestamptz as s_at, end_manual_at > $2::timestamptz as e_at
       from boundaries where city_id = $1`,
    [cityId, T0],
  )) as { s: string; e: string; s_at: boolean; e_at: boolean }[];
  assert.deepEqual(r, { s: '2026-10-15', e: '2026-10-15', s_at: true, e_at: true });
});

test('auto_winning_future_start_keeps_planned: 자동이 이긴 미래 시작일이면 진행예정 유지', async (t) => {
  const { pg, cityId } = await setup(t);
  // 수동 과거 시작일(T1)이 자동 먼 미래 시작일(T2)에 밀림 → 보이는 시작일이 미래 → 진행중으로 올리지 않는다.
  await insertB(pg, cityId, { status_auto: '진행예정', start_manual: '2020-01-01', start_manual_at: T1, start_auto: '2099-01-01', start_auto_at: T2, start_flag: '자동' });
  const [{ status }] = (await pg.query("select status from v_boundaries where city_id = $1", [cityId])) as { status: string }[];
  assert.equal(status, '진행예정');
});
