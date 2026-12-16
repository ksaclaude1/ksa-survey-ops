// 106차 admin_recompute_reset(실제 PGlite + 전체 마이그레이션): 한 도시 계산 결과·바운더리 상태를 백업 뒤 비움,
// 폴리곤·담당·메모·영상·시트 km·다른 도시는 그대로, 골목 규칙 표시 = 첫날 전날. 트리거가 비운 값을 되살리지 않는지도.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makePg, type Pg } from './pg.ts';

const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);

async function setup(t: TestContext): Promise<{ pg: Pg; a: number; b: number }> {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query("insert into users (name, pin_entry, is_admin) values ('관리', 'x', true), ('가', 'y', false)");
  const ids: number[] = [];
  for (const name of ['제다', '다른시']) {
    const [{ id }] = (await pg.query('insert into cities (name) values ($1) returning id', [name])) as { id: number }[];
    ids.push(id);
    await pg.query(
      `insert into boundaries (city_id, bid, polygon, length_m, assignee, note, status_auto, done_m, start_auto, end_auto, video_note)
       values ($1, 'B1', $2::jsonb, 1000, '가', '메모', '완료', 900, '2026-11-05', '2026-11-08', '영상')`, [id, POLYGON]);
    await pg.query(
      `update boundaries set status_manual = '진행중', status_manual_at = now(), end_manual = '2026-11-09', end_manual_at = now(),
              manual_done = true, manual_by = '관리', manual_at = now(), manual_done_on = '2026-11-09', field_done = true,
              field_done_by = '자동', field_done_at = now(), done_rk4_m = 100, done_auto_day = '2026-11-08', manual_rk4_day = '2026-11-09'
        where city_id = $1`, [id]);
    await pg.query(`insert into counted_links (city_id, kind, link_idx, bid, first_day, name, reason) values ($1, 'alley', 1, 'B1', '2026-11-05', '가', 'rst')`, [id]);
    await pg.query(`insert into daily_km (city_id, day, name, km, source) values ($1, '2026-11-05', '가', 3, '자동'), ($1, '2026-10-01', '가', 7, '시트')`, [id]);
    await pg.query(`insert into daily_done (city_id, day, name, done_m, done_boundaries) values ($1, '2026-11-05', '가', 900, 1)`, [id]);
    await pg.query(`insert into boundary_days (city_id, day, bid, status, done_m) values ($1, '2026-11-05', 'B1', '완료', 900)`, [id]);
  }
  const marks = JSON.stringify({ [ids[0]]: '2026-11-10', [ids[1]]: '2026-11-09' });
  for (const k of ['alley_rule_v2', 'alley_rule_v3']) {
    await pg.query('insert into settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value', [k, marks]);
  }
  return { pg, a: ids[0], b: ids[1] };
}

const count = async (pg: Pg, sql: string, p: unknown[]) => Number(((await pg.query(sql, p)) as { n: string }[])[0].n);

test('recompute_reset clears one city computed state + statuses, keeps human config, other city untouched', async (t) => {
  const { pg, a, b } = await setup(t);
  const otherBefore = JSON.stringify(await pg.query('select * from boundaries where city_id = $1', [b]));
  const [{ r }] = (await pg.query("select admin_recompute_reset($1, '2026-11-04') as r", [a])) as { r: any }[];
  assert.equal(r.counted_links, 1);
  assert.equal(r.daily_km_auto, 1);
  assert.equal(r.mark, '2026-11-03');

  const [x] = (await pg.query('select * from boundaries where city_id = $1', [a])) as any[];
  assert.equal(x.status_auto, '진행예정');
  for (const k of ['start_auto', 'end_auto', 'done_auto_day', 'manual_rk4_day', 'field_done_by', 'status_auto_at', 'end_auto_at']) {
    assert.equal(x[k], null, k);
  }
  assert.equal(x.field_done, false); // 계산이 켠(자동) 현장 완료는 끔
  assert.equal(Number(x.done_m), 0);
  // 리뷰 106 H1: 사람 값(시트 가져오기가 넣은 것)은 남긴다 — 다시 계산 동안 그날 완료 몫을 센다
  assert.equal(x.status_manual, '진행중');
  assert.ok(x.end_manual);
  assert.ok(x.manual_done_on);
  assert.deepEqual([x.assignee, x.note, x.video_note, Number(x.length_m)], ['가', '메모', '영상', 1000]);
  assert.ok(x.polygon);

  for (const tb of ['counted_links', 'daily_done', 'boundary_days']) {
    assert.equal(await count(pg, `select count(*) n from ${tb} where city_id = $1`, [a]), 0, tb);
  }
  assert.equal(await count(pg, "select count(*) n from daily_km where city_id = $1 and source = '시트'", [a]), 1);

  // 다른 도시는 그대로
  assert.equal(JSON.stringify(await pg.query('select * from boundaries where city_id = $1', [b])), otherBefore);
  assert.equal(await count(pg, 'select count(*) n from counted_links where city_id = $1', [b]), 1);

  const [{ v }] = (await pg.query("select value v from settings where key = 'alley_rule_v3'")) as { v: Record<string, string> }[];
  assert.equal(v[String(a)], '2026-11-03');
  assert.equal(v[String(b)], '2026-11-09');

  // 백업: 지운 행이 다 남아 되살릴 수 있다
  assert.equal(await count(pg, "select count(*) n from recompute_backup where city_id = $1 and tbl = 'counted_links'", [a]), 1);
  const [bk] = (await pg.query("select row from recompute_backup where city_id = $1 and tbl = 'boundaries'", [a])) as { row: any }[];
  assert.equal(bk.row.status_manual, '진행중');
  assert.equal(bk.row.end_manual, '2026-11-09');
});

test('recompute_reset keeps a human field_done and creates missing alley rule marks', async (t) => {
  const { pg, a } = await setup(t);
  await pg.query("update boundaries set field_done_by = '관리' where city_id = $1", [a]);
  await pg.query("delete from settings where key in ('alley_rule_v2', 'alley_rule_v3')");
  await pg.query("select admin_recompute_reset($1, '2026-11-04')", [a]);
  const [x] = (await pg.query('select field_done, field_done_by from boundaries where city_id = $1', [a])) as any[];
  assert.deepEqual([x.field_done, x.field_done_by], [true, '관리']);
  const rows = (await pg.query("select key, value from settings where key like 'alley_rule_v%' order by key")) as { key: string; value: any }[];
  assert.deepEqual(rows.map((r) => [r.key, r.value[String(a)]]), [['alley_rule_v2', '2026-11-03'], ['alley_rule_v3', '2026-11-03']]);
});

test('recompute_reset rejects unknown city / null first day', async (t) => {
  const { pg } = await setup(t);
  await assert.rejects(pg.query("select admin_recompute_reset(99999, '2026-11-04')"), /bad_request/);
  await assert.rejects(pg.query('select admin_recompute_reset(1, null)'), /bad_request/);
});
