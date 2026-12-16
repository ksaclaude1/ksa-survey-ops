// 106차: 시트로 넣은 일일 거리(source '시트')는 계산(compute_record의 '자동' upsert)이 덮지 않는다 + compute_sheet_km.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from './pg.ts';

const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);
const DAY = '2026-11-12';

test('sheet daily km survives compute_record; auto km still written for others', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query("insert into users (name, pin_entry, is_admin) values ('관리', 'x', true), ('가', 'y', false), ('나', 'z', false)");
  const [{ id }] = (await pg.query("insert into cities (name) values ('제다') returning id")) as { id: number }[];
  await pg.query(`insert into boundaries (city_id, bid, polygon, length_m) values ($1, 'B1', $2::jsonb, 1000)`, [id, POLYGON]);
  await pg.query(`insert into daily_km (city_id, day, name, km, source) values ($1, $2, '가', 112, '시트')`, [id, DAY]);
  const [{ v: run }] = (await pg.query("select compute_run_start($1, 'manual', null) as v", [DAY])) as { v: string }[];
  await pg.query('select compute_record($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb)', [
    Number(run), id, DAY, '[]',
    JSON.stringify([{ name: '가', km: 150.5, done_m: 0, done_boundaries: 0 }, { name: '나', km: 80, done_m: 0, done_boundaries: 0 }]),
    '[]',
  ]);
  const rows = (await pg.query('select name, km, source from daily_km where city_id = $1 and day = $2 order by name', [id, DAY])) as any[];
  assert.deepEqual(rows.map((r) => [r.name, Number(r.km), r.source]), [['가', 112, '시트'], ['나', 80, '자동']]);

  const [{ m }] = (await pg.query('select compute_sheet_km($1, $2) as m', [id, DAY])) as { m: Record<string, number> }[];
  assert.deepEqual(m, { 가: 112 });

  // 시트 → 시트 갱신(다시 가져오기)은 된다
  await pg.query(`update daily_km set km = 120 where city_id = $1 and day = $2 and name = '가'`, [id, DAY]);
  const [{ km }] = (await pg.query(`select km from daily_km where city_id = $1 and day = $2 and name = '가'`, [id, DAY])) as any[];
  assert.equal(Number(km), 120);
});
