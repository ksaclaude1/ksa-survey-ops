// 34차 통제정보: PAR 저장(관리자만, 다시 안 줌)·상태·[지금 받기] dispatch, 러너 RPC 계약(기록·같은 날 다시 돌림 가드·오늘 완료 판단·abort), 내려받기(누구나·조각).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache, type FetchFn } from '../google_token.ts';
import { riyadhToday } from '../validate.ts';
import { PAR_RE } from '../control_info.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const NOW = new Date('2026-11-07T06:00:00Z');
const DAY = riyadhToday(NOW);
const TOKEN = 'SECRETTOKEN_abc-123xyz';
const PAR = `https://ns1.objectstorage.me-jeddah-1.oci.customer-oci.com/p/${TOKEN}/n/ns1/b/prod_partner_common/o/`;
const POLYGON = JSON.stringify([[[46, 24], [46.1, 24], [46.1, 24.1], [46, 24]]]);

type Setup = {
  pg: Pg;
  drive: FakeDrive;
  handler: (req: Request) => Promise<Response>;
  tokens: Record<string, string>;
  city: number;
  dispatches: unknown[];
  logs: unknown[][];
};

async function setup(t: TestContext, opts: { github?: boolean; status?: number } = {}): Promise<Setup> {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const dispatches: unknown[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    if (String(url).startsWith('https://api.github.com/')) {
      dispatches.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: opts.status ?? 204 });
    }
    return pg.fetch(url, init);
  };
  const e: Env = opts.github === false ? env() : { ...env(), GITHUB_REPO: 'owner/repo', GITHUB_TOKEN: 'ghp_x' };
  const tokens: Record<string, string> = {};
  for (const [i, [name, admin]] of ([['관리자', true], ['가', false]] as const).entries()) {
    const entry = await pinEntry(String(1000 + i), String(i).repeat(32));
    await pg.query('insert into users (name, pin_entry, is_admin, is_surveyor) values ($1, $2, $3, true)', [name, entry, admin]);
    tokens[name] = await tokenFor(e, name, entry);
  }
  const [{ id }] = (await pg.query("insert into cities (name) values ('테스트시') returning id")) as { id: number }[];
  await pg.query("insert into boundaries (city_id, bid, polygon) values ($1, 'B1', $2::jsonb), ($1, 'B2', $2::jsonb)", [id, POLYGON]);
  await pg.query("insert into cities (name) values ('빈도시')"); // 바운더리 없음 — 39차부터 러너 대상(아마나로 나눔)
  const logs: unknown[][] = [];
  const handler = makeHandler(e, fetchFn, () => NOW, (...a) => logs.push(a));
  return { pg, drive, handler, tokens, city: Number(id), dispatches, logs };
}

function call(s: Setup, who: string, body: unknown): Promise<Response> {
  return s.handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${s.tokens[who]}` }, body: JSON.stringify(body) }));
}

async function rpc<T>(pg: Pg, sql: string, params: unknown[] = []): Promise<T> {
  const [{ v }] = (await pg.query(`select ${sql} as v`, params)) as { v: T }[];
  return v;
}

function record(pg: Pg, day: string, status: string, cities: unknown[], md5 = 'm1', release = 'r1'): Promise<number> {
  return rpc(pg, `control_info_record($1::date, $2, null, $3, $4, 10, 3, $5::jsonb)`, [day, status, release, md5, JSON.stringify(cities)]);
}

test('PAR_RE: 버킷·모양 (fetch_ripc와 같음)', () => {
  assert.ok(PAR_RE.test(PAR));
  for (const bad of [PAR.replace('prod_partner_common', 'stg_partner_common'), PAR.slice(0, -1), PAR.replace('https', 'http'), `${PAR}x`,
    PAR.replace('customer-oci.com', 'evil.com')]) assert.ok(!PAR_RE.test(bad), bad);
});

test('par_set: 관리자만, 모양 검사(끝 / 붙임), 저장 시각만 — PAR는 응답·로그·상태 어디에도 안 나옴', async (t) => {
  const s = await setup(t);
  assert.equal((await call(s, '가', { action: 'control_info_par_set', url: PAR })).status, 403);
  assert.equal((await call(s, '관리자', { action: 'control_info_par_set', url: PAR.replace('prod_', 'stg_') })).status, 400);
  assert.equal((await call(s, '관리자', { action: 'control_info_par_set', url: 12 })).status, 400);
  const before = await (await call(s, '관리자', { action: 'control_info_admin' })).json();
  assert.deepEqual(before, { par_set: false, par_saved_at: null, run: null });
  const r = await call(s, '관리자', { action: 'control_info_par_set', url: ` ${PAR.slice(0, -1)} ` });
  assert.equal(r.status, 200);
  const text = await r.text();
  const body = JSON.parse(text);
  assert.equal(body.par_set, true);
  assert.ok(typeof body.par_saved_at === 'string');
  assert.equal(await rpc(s.pg, 'control_info_par()'), PAR); // 러너(서비스 키)만 원문
  const admin = await (await call(s, '관리자', { action: 'control_info_admin' })).text();
  const status = await (await call(s, '가', { action: 'control_info_status', city_id: s.city })).text();
  for (const out of [text, admin, status, JSON.stringify(s.logs)]) assert.ok(!out.includes(TOKEN) && !out.includes('customer-oci'), out);
  assert.equal((await call(s, '가', { action: 'control_info_admin' })).status, 403);
  // SQL도 모양을 본다(이중 방어)
  await assert.rejects(s.pg.query(`select app_control_info_par_set('관리자', 'https://x.test/')`));
});

test('러너 계약: cities(39차 — 도시 전부 + 고른 아마나)·record·last·abort', async (t) => {
  const s = await setup(t);
  await s.pg.query("update cities set control_ammana = 'أمانة محافظة جدة' where id = $1", [s.city]);
  const cities = await rpc<{ id: number; name: string; ammana: string | null }[]>(s.pg, 'control_info_cities()');
  assert.deepEqual(cities.map((c) => [c.name, c.ammana]), [['테스트시', 'أمانة محافظة جدة'], ['빈도시', null]]);
  await rpc(s.pg, 'control_info_run_start($1::date)', ['2026-11-06']);
  assert.equal(await record(s.pg, '2026-11-06', '완료', [{ city_id: s.city, status: '완료', count: 3, file_name: 'a.zip', file_id: 'F1', size: 5 },
    { city_id: 999, status: '완료', count: 1, file_name: 'x.zip', file_id: 'F9', size: 1 }]), 1); // 지운 도시는 건너뜀
  assert.deepEqual(await rpc(s.pg, 'control_info_last()'), { release: 'r1', md5: 'm1' }); // 원본 대조·로그용
  await s.pg.query(`select control_info_record($1::date, '실패', 'x', 'r2', 'm2', null, null, '[]'::jsonb)`, [DAY]);
  assert.deepEqual(await rpc(s.pg, 'control_info_last()'), { release: 'r1', md5: 'm1' }); // 마지막 '완료' 기준
  await assert.rejects(record(s.pg, DAY, '완료', [{ city_id: s.city, status: '완료', count: 1 }])); // 완료면 file_id 필수
  await assert.rejects(record(s.pg, DAY, '대기', []));
  await assert.rejects(record(s.pg, DAY, '갱신 없음', [])); // 리뷰 I2: 더는 없는 상태
  // 리뷰 m6: abort는 그 날(오늘)만 — 다른 날의 대기는 그대로
  await rpc(s.pg, 'control_info_run_start($1::date)', [DAY]);
  await rpc(s.pg, 'control_info_run_start($1::date)', ['2026-11-05']);
  assert.equal(await rpc(s.pg, `control_info_abort($1::date, 'runner_failed')`, [DAY]), 1);
  assert.equal(await rpc(s.pg, `control_info_abort($1::date, 'runner_failed')`, [DAY]), 0);
  const [{ st }] = (await s.pg.query(`select status as st from control_info_runs where day = '2026-11-05'`)) as { st: string }[];
  assert.equal(st, '받는 중');
  for (const fn of ['control_info_par()', 'control_info_cities()', 'control_info_last()', 'control_info_today(date)',
    'control_info_ammana_record(date, jsonb)', 'app_control_info_ammana(text, bigint)', 'app_control_info_set_ammana(text, bigint, text)']) {
    const [{ v }] = (await s.pg.query(`select has_function_privilege('authenticated', '${fn.replace('()', '()')}', 'execute') as v`)) as { v: boolean }[];
    assert.equal(v, false, fn);
  }
});

test('리뷰 I1: 같은 날 다시 돌린 기록은 그날 완료·없음 도시 행을 내리거나 파일을 지우지 않는다', async (t) => {
  const s = await setup(t);
  const done = { city_id: s.city, status: '완료', count: 3, file_name: 'a.zip', file_id: 'F1', size: 5 };
  await record(s.pg, DAY, '완료', [done]);
  await record(s.pg, DAY, '실패', [{ city_id: s.city, status: '실패', error: 'drive down' }]);
  const row = async () => ((await s.pg.query('select status, file_id, count from control_info where day = $1 and city_id = $2', [DAY, s.city])) as unknown[])[0];
  assert.deepEqual(await row(), { status: '완료', file_id: 'F1', count: 3 });
  await record(s.pg, DAY, '완료', [{ ...done, count: 4, file_id: 'F2' }]); // 새 진짜 결과는 덮는다
  assert.deepEqual(await row(), { status: '완료', file_id: 'F2', count: 4 });
  await record(s.pg, DAY, '완료', [{ city_id: s.city, status: '없음', count: 0 }]); // '없음'도 진짜 결과
  assert.deepEqual(await row(), { status: '없음', file_id: null, count: 0 });
  await record(s.pg, DAY, '실패', [{ city_id: s.city, status: '실패', error: 'x' }]);
  assert.deepEqual(await row(), { status: '없음', file_id: null, count: 0 });
  // 오늘 판단(두 번째 cron): 실행 상태 + 오늘 결과 있는 도시
  assert.deepEqual(await rpc(s.pg, 'control_info_today($1::date)', [DAY]), { status: '실패', cities: [s.city] });
  assert.deepEqual(await rpc(s.pg, 'control_info_today($1::date)', ['2026-01-01']), { status: null, cities: [] });
});

test('status: latest = 최근 완료·없음, days = 파일 있는 날(최근 순), PAR 만료는 조사자에게도 / 다른 오류는 관리자만', async (t) => {
  const s = await setup(t);
  const empty = await (await call(s, '가', { action: 'control_info_status', city_id: s.city })).json();
  assert.deepEqual(empty, { city_id: s.city, latest: null, days: [], run: null });
  await record(s.pg, '2026-11-01', '완료', [{ city_id: s.city, status: '완료', count: 7, file_name: '테스트시_공사구간_20261101.zip', file_id: 'F1', size: 50 }]);
  await record(s.pg, '2026-11-02', '완료', [{ city_id: s.city, status: '완료', count: 4, file_name: '테스트시_공사구간_20261102.zip', file_id: 'F2', size: 40 }]);
  await record(s.pg, '2026-11-03', '완료', [{ city_id: s.city, status: '실패', error: 'x' }]); // 실패 도시 행은 latest가 아님
  await s.pg.query(`select control_info_record('2026-11-04', '실패', 'OCI x 500', null, null, null, null, '[]'::jsonb)`);
  const st = await (await call(s, '가', { action: 'control_info_status', city_id: s.city })).json();
  // 39차: finished_at(화면 "최신 업데이트")·error('없음'의 이유)
  assert.ok(typeof st.latest.finished_at === 'string' && st.days.every((d: { finished_at: unknown }) => typeof d.finished_at === 'string'));
  const strip = ({ finished_at: _f, ...rest }: Record<string, unknown>) => rest;
  assert.deepEqual(strip(st.latest), { day: '2026-11-02', status: '완료', count: 4, file_name: '테스트시_공사구간_20261102.zip', size: 40, error: null });
  assert.deepEqual(st.days.map(strip), [
    { day: '2026-11-02', count: 4, size: 40, file_name: '테스트시_공사구간_20261102.zip' },
    { day: '2026-11-01', count: 7, size: 50, file_name: '테스트시_공사구간_20261101.zip' },
  ]);
  assert.deepEqual([st.run.day, st.run.status, st.run.error], ['2026-11-04', '실패', null]); // 조사자에겐 오류 글 없음
  const ad = await (await call(s, '관리자', { action: 'control_info_status', city_id: s.city })).json();
  assert.equal(ad.run.error, 'OCI x 500');
  await s.pg.query(`select control_info_record('2026-11-05', '실패', 'PAR 만료', null, null, null, null, '[]'::jsonb)`);
  assert.equal((await (await call(s, '가', { action: 'control_info_status', city_id: s.city })).json()).run.error, 'PAR 만료');
  for (const bad of [undefined, 0, '1', 1.5]) assert.equal((await call(s, '가', { action: 'control_info_status', city_id: bad })).status, 400);
});

test('176차 mine: 배정 바운더리가 가장 많은 도시, 없으면 최근 완료 도시, 둘 다 없으면 null', async (t) => {
  const s = await setup(t);
  const mine = async (who: string) => (await call(s, who, { action: 'control_info_mine' })).json();
  assert.equal(await mine('가'), null);
  const [{ id: other }] = (await s.pg.query("select id from cities where name = '빈도시'")) as { id: number }[];
  await record(s.pg, '2026-11-02', '완료', [{ city_id: other, status: '완료', count: 1, file_name: 'x.zip', file_id: 'F9', size: 9 }]);
  assert.equal((await mine('가')).city_id, Number(other)); // 배정 없음 → 최근 완료 도시
  await s.pg.query("update boundaries set assignee = '가' where city_id = $1", [s.city]);
  const st = await mine('가');
  assert.deepEqual([st.city_id, st.city, st.latest], [s.city, '테스트시', null]);
  assert.equal((await mine('관리자')).city_id, Number(other)); // 사람마다
  // 11-30 고침: 배정이 적어도 통제정보가 있는 도시를 먼저(테스트시 2개·자료 없음 < 빈도시 1개·완료 있음)
  await s.pg.query("insert into boundaries (city_id, bid, polygon, assignee) values ($1, 'O1', $2::jsonb, '가')", [other, POLYGON]);
  const has = await mine('가');
  assert.deepEqual([has.city_id, has.days[0].day], [Number(other), '2026-11-02']);
});

test('39차 아마나: 러너가 목록을 통째로 바꿈, 관리자만 보고 고름(null·빈 글 = 자동), 상태에 없음 이유', async (t) => {
  const s = await setup(t);
  const JED = 'أمانة محافظة جدة';
  assert.equal(await rpc(s.pg, `control_info_ammana_record('2026-11-06', $1::jsonb)`,
    [JSON.stringify([{ value: 'أمانة منطقة تبوك', count: 5 }])]), 1);
  assert.equal(await rpc(s.pg, `control_info_ammana_record($1::date, $2::jsonb)`,
    [DAY, JSON.stringify([{ value: ` ${JED}`, count: 3 }, { value: JED, count: 2 }, { value: 'أمانة منطقة المدينة المنورة', count: 9 }, { value: ' ', count: 1 }])]), 2);
  await assert.rejects(s.pg.query(`select control_info_ammana_record(null, '[]'::jsonb)`));
  assert.equal((await call(s, '가', { action: 'control_info_ammana', city_id: s.city })).status, 403);
  const a = await (await call(s, '관리자', { action: 'control_info_ammana', city_id: s.city })).json();
  assert.deepEqual(a, { choice: null, day: DAY, values: [{ value: 'أمانة منطقة المدينة المنورة', count: 9 }, { value: JED, count: 5 }] });
  assert.equal((await call(s, '가', { action: 'control_info_set_ammana', city_id: s.city, value: JED })).status, 403);
  const set = await (await call(s, '관리자', { action: 'control_info_set_ammana', city_id: s.city, value: ` ${JED} ` })).json();
  assert.equal(set.choice, JED);
  const cities = await rpc<{ id: number; ammana: string | null }[]>(s.pg, 'control_info_cities()');
  assert.equal(cities.find((c) => c.id === s.city)?.ammana, JED);
  assert.equal((await (await call(s, '관리자', { action: 'control_info_set_ammana', city_id: s.city, value: '' })).json()).choice, null);
  assert.equal((await (await call(s, '관리자', { action: 'control_info_set_ammana', city_id: s.city, value: JED })).json()).choice, JED);
  assert.equal((await (await call(s, '관리자', { action: 'control_info_set_ammana', city_id: s.city, value: null })).json()).choice, null);
  for (const bad of [3, 'x'.repeat(256)]) assert.equal((await call(s, '관리자', { action: 'control_info_set_ammana', city_id: s.city, value: bad })).status, 400);
  assert.equal((await call(s, '관리자', { action: 'control_info_set_ammana', city_id: 99999, value: JED })).status, 404);
  assert.equal((await call(s, '관리자', { action: 'control_info_ammana', city_id: 99999 })).status, 404);
  // '없음'의 이유는 조사자도 본다
  await record(s.pg, DAY, '완료', [{ city_id: s.city, status: '없음', count: 0, error: '통제정보 아마나를 [도시 설정]에서 골라 주세요' }]);
  const st = await (await call(s, '가', { action: 'control_info_status', city_id: s.city })).json();
  assert.deepEqual([st.latest.status, st.latest.error], ['없음', '통제정보 아마나를 [도시 설정]에서 골라 주세요']);
});

test('request: 관리자만, 대기 + dispatch digging, 30분 안 다시는 409, 보내기 실패면 실패로, GitHub 없으면 503', async (t) => {
  const s = await setup(t);
  assert.equal((await call(s, '가', { action: 'control_info_request' })).status, 403);
  const r = await call(s, '관리자', { action: 'control_info_request' });
  assert.deepEqual([r.status, await r.json()], [200, { ok: true, day: riyadhToday(new Date()) }]); // 날은 DB now() — 고정 NOW가 아님
  assert.deepEqual(s.dispatches, [{ event_type: 'digging', client_payload: {} }]);
  assert.equal((await call(s, '관리자', { action: 'control_info_request' })).status, 409);
  const ad = await (await call(s, '관리자', { action: 'control_info_admin' })).json();
  assert.equal(ad.run.status, '대기');

  const f = await setup(t, { status: 500 });
  assert.equal((await call(f, '관리자', { action: 'control_info_request' })).status, 502);
  assert.deepEqual([(await (await call(f, '관리자', { action: 'control_info_admin' })).json()).run.status], ['실패']);
  const g = await setup(t, { github: false });
  assert.equal((await call(g, '관리자', { action: 'control_info_request' })).status, 503);
});

test('get: 누구나 받음(file_id로 바이트 그대로), day 고르기, 없으면 404, 조각·409 changed', async (t) => {
  const s = await setup(t);
  assert.equal((await call(s, '가', { action: 'control_info_get', city_id: s.city })).status, 404);
  const a = Uint8Array.from({ length: 10 }, (_, i) => i * 7);
  const b = new Uint8Array([80, 75, 3, 4]);
  s.drive.seedFile('zipA', 'a.zip', 'root', { bytes: a });
  s.drive.seedFile('zipB', 'b.zip', 'root', { bytes: b });
  await record(s.pg, '2026-11-01', '완료', [{ city_id: s.city, status: '완료', count: 1, file_name: 'b.zip', file_id: 'zipB', size: 4 }]);
  await record(s.pg, '2026-11-02', '완료', [{ city_id: s.city, status: '완료', count: 1, file_name: 'a.zip', file_id: 'zipA', size: 10 }]);
  await record(s.pg, '2026-11-03', '완료', [{ city_id: s.city, status: '없음', count: 0 }]);
  const r = await call(s, '가', { action: 'control_info_get', city_id: s.city });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Content-Type'), 'application/zip');
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), a); // 최근 '완료'(11-03 '없음'은 파일 없음)
  const old = await call(s, '가', { action: 'control_info_get', city_id: s.city, day: '2026-11-01' });
  assert.deepEqual(new Uint8Array(await old.arrayBuffer()), b);
  assert.equal((await call(s, '가', { action: 'control_info_get', city_id: s.city, day: '2026-11-03' })).status, 404);
  assert.equal((await call(s, '가', { action: 'control_info_get', city_id: s.city, day: '2026-02-30' })).status, 400);
  const part = await call(s, '가', { action: 'control_info_get', city_id: s.city, offset: 4, length: 4, size: 10 });
  assert.equal(part.headers.get('X-Total-Size'), '10');
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), a.slice(4, 8));
  const changed = await call(s, '가', { action: 'control_info_get', city_id: s.city, offset: 0, length: 4, size: 12 });
  assert.deepEqual([changed.status, await changed.json()], [409, { error: 'changed' }]);
  for (const bad of [{ offset: -1, length: 4, size: 10 }, { offset: 0, size: 10 }, { offset: 10, length: 1, size: 10 }]) {
    assert.equal((await call(s, '가', { action: 'control_info_get', city_id: s.city, ...bad })).status, 400, JSON.stringify(bad));
  }
  await s.pg.query('update users set active = false where name = $1', ['가']);
  assert.notEqual((await call(s, '가', { action: 'control_info_get', city_id: s.city })).status, 200); // 비활성은 못 받음
});
