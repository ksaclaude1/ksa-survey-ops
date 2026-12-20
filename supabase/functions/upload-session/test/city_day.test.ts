// 12-17 「class="today" 도시별로 · gpslog나 없으면 rst로 도시 판별 · 영상조사DB는 올릴 때 지역」
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { gpsPoints, rstPoints, sample } from '../city_detect.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

test('12-17 gpsPoints·rstPoints: NMEA GGA(fix>0)·rst 32바이트 기록 → [경도, 위도]', () => {
  const nmea = [
    '$GPGGA,010203.00,2442.0000,N,04642.0000,E,1,08,0.9,600.0,M,,,,*47',
    '$GPGGA,010204.00,2442.0000,N,04642.0000,E,0,00,,,M,,,,*47', // fix 0 = 버림
    '$GPRMC,010203.00,A,2442.0000,N,04642.0000,E,0.0,0.0,171226,,,A*00',
    '$GNGGA,010205.00,2130.0000,S,03912.0000,W,2,08,0.9,10.0,M,,,,*47',
  ].join('\r\n');
  assert.deepEqual(gpsPoints(nmea), [[46.7, 24.7], [-39.2, -21.5]]);
  const buf = new ArrayBuffer(96);
  const v = new DataView(buf);
  v.setFloat64(8, 39.2, true); v.setFloat64(16, 21.5, true); // 0: 제다
  // 32: 0,0 = 버림
  v.setFloat64(72, 46.7, true); v.setFloat64(80, 24.7, true); // 64: 리야드
  assert.deepEqual(rstPoints(new Uint8Array(buf)), [[39.2, 21.5], [46.7, 24.7]]);
  assert.equal(sample(Array.from({ length: 1000 }, (_, i) => i), 10).length, 10);
});

test('12-17 upload_city_auto·city_day·submissions_for city_id·영상 도시', async (t) => {
  resetTokenCache();
  const pg = await makePg();
  t.after(() => pg.close());
  const E1 = await pinEntry('1111');
  const E2 = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: E1, 김봉근: E2 }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-11-05T09:00:00Z'), () => {});
  const call = async (body: Record<string, unknown>) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${await tokenFor(e, '배준호', E1)}` }, body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  await handler(new Request('https://x.test/', { method: 'POST', body: JSON.stringify({ action: 'names' }) }));
  await pg.query(`insert into users (name, pin_entry) values ('말릭1', $1)`, [E2]);
  const sq = (x: number, y: number) => JSON.stringify([[[x, y], [x + 0.1, y], [x + 0.1, y + 0.1], [x, y]]]);
  const [{ id: riyadh }] = (await pg.query("insert into cities (name) values ('리야드') returning id")) as { id: number }[];
  const [{ id: jeddah }] = (await pg.query("insert into cities (name) values ('제다') returning id")) as { id: number }[];
  await pg.query(`insert into boundaries (city_id, bid, polygon) values ($1, 'R1', $2::jsonb), ($3, 'J1', $4::jsonb)`, [riyadh, sq(46.7, 24.7), jeddah, sq(39.2, 21.5)]);
  const auto = async (name: string, pts: number[][]) => ((await pg.query("select upload_city_auto($1, '2026-11-05', $2::jsonb) as c", [name, JSON.stringify(pts)])) as { c: number | null }[])[0].c;

  assert.equal(await auto('말릭1', [[39.25, 21.55], [39.22, 21.52], [39.21, 21.51], [46.75, 24.75]]), jeddah); // 제다 3 > 리야드 1
  assert.equal(await auto('김봉근', [[10, 10], [10, 10], [10, 10]]), null); // 어느 도시도 아님 = 안 적음
  assert.equal(await auto('김봉근', [[46.75, 24.75]]), null); // 점 3개 미만

  const day = async (city: number) => ((await pg.query("select city_day($1, '2026-11-05') as d", [city])) as { d: { surveyors: string[]; video_done: string[] } }[])[0].d;
  assert.deepEqual((await day(jeddah)).surveyors, ['김봉근', '말릭1', '배준호']); // 김봉근·배준호 = 어디서도 안 함 → 모든 도시
  assert.deepEqual((await day(riyadh)).surveyors, ['김봉근', '배준호']);
  // 리야드에 현장 명단이 생기면 명단만(+그날 리야드에 올린 사람)
  await pg.query("insert into city_members (city_id, name, kind) values ($1, '배준호', 'field')", [riyadh]);
  assert.deepEqual((await day(riyadh)).surveyors, ['배준호']);
  assert.deepEqual((await day(jeddah)).surveyors, ['김봉근', '말릭1']); // 배준호는 이제 리야드 명단

  // 영상: 고른 도시 / 도시 없는 옛 기록은 명단 밖·다른 도시 기록이 없으면 어디나
  await pg.query("select video_upload_record('2026-11-05', '영상A', $1)", [jeddah]);
  await pg.query("select video_upload_record('2026-11-05', '옛영상')");
  assert.deepEqual((await day(jeddah)).video_done, ['영상A', '옛영상']);
  assert.deepEqual((await day(riyadh)).video_done, []); // 리야드는 명단이 있어 명단 밖 옛 기록은 안 보임

  // 12-20 last_upload: 그 도시에 DB가 올라온 마지막 날 — 영상(고른 도시) · 조사DB(완료 + 그날 upload_city). '없음'·도시 없는 영상은 안 셈
  const last = async (city: number) => ((await pg.query("select city_day($1, '2026-11-05') ->> 'last_upload' as d", [city])) as { d: string | null }[])[0].d;
  assert.equal(await last(jeddah), '2026-11-05');
  assert.equal(await last(riyadh), null);
  await pg.query("insert into upload_city (name, day, city_id) values ('배준호', '2026-11-03', $1), ('배준호', '2026-11-04', $1)", [riyadh]);
  await pg.query("insert into submissions (day, name, state, rst_files) values ('2026-11-03', '배준호', '완료', 1), ('2026-11-04', '배준호', '없음', 0)");
  assert.equal(await last(riyadh), '2026-11-03');

  // 대시보드·지난 날 제출: 그 도시 사람의 제출만
  await pg.query("insert into submissions (day, name, state, rst_files) values ('2026-11-05', '말릭1', '완료', 1), ('2026-11-04', '말릭1', '완료', 1)");
  const dj = (await call({ action: 'dashboard', city_id: jeddah, polygons: false })).body;
  assert.deepEqual(dj.surveyors, ['김봉근', '말릭1']);
  assert.deepEqual(dj.submissions.map((s: any) => s.name), ['말릭1']);
  assert.equal(dj.last_upload, '2026-11-05');
  const dr = (await call({ action: 'dashboard', city_id: riyadh, polygons: false })).body;
  assert.deepEqual(dr.submissions, []);
  assert.equal(dr.last_upload, '2026-11-03');
  const past = (await call({ action: 'submissions_for', day: '2026-11-04', city_id: jeddah })).body;
  assert.deepEqual(past.submissions.map((s: any) => s.name), ['말릭1']); // 11-04는 기록 없음 → 마지막(11-05 이후는 안 봄)… 어디서도 안 함 = 모든 도시
  assert.deepEqual((await call({ action: 'submissions_for', day: '2026-11-04' })).body.surveyors, undefined); // city_id 없으면 예전 그대로
  const cities = (await call({ action: 'cities' })).body.cities;
  assert.deepEqual(cities.map((c: any) => c.name), ['리야드', '제다']);
});
