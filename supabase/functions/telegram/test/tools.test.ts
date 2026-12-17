// 12-16 텔레그램 비서 명령 실행(runCommand)·읽기 도구가 그 사람 이름·권한으로 기존 액션을 부르는지(진짜 DB)
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from '../../upload-session/test/pg.ts';
import { SERVICE_KEY } from '../../upload-session/test/helpers.ts';
import type { Begin } from '../reader.ts';
import { compact, makeTools } from '../tools.ts';

test('12-16 tools: N1 요청·권한·오류 문구·읽기', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true), ('조사자', 'y', false)`);
  const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', GOOGLE_REFRESH_TOKEN: 'r', TOKEN_SECRET: 'x'.repeat(43) };
  const tools = makeTools(env, pg.fetch, () => {}, pg.transaction as Begin, () => new Date('2026-12-16T09:00:00Z'));
  const admin = { name: '배준호', is_admin: true, can_command: true };

  assert.match(await tools.runCommand({ ...admin, can_command: false }, 'n1_request', { day: '2026-12-15' }), /명령 권한이 없습니다/);
  const r = await tools.runCommand(admin, 'n1_request', { day: '2026-12-15', use_r: false });
  assert.match(r, /N1 요청 \d+번을 등록했습니다 — 2026-12-15\. ⚠ 요청 받는 업로더가 지금 응답이 없습니다/);
  assert.deepEqual(await pg.query(`select day::text, use_r, requested_by, status from n1_requests`),
    [{ day: '2026-12-15', use_r: false, requested_by: '배준호', status: 'pending' }]);
  assert.match(await tools.runCommand(admin, 'n1_request', { day: '2026-12-15' }), /이미 대기·진행 중/);
  assert.match(await tools.runCommand(admin, 'compute_request', { day: '2026-12-15' }), /GitHub 연결이 설정되지 않았습니다/);

  await assert.rejects(tools.readTool({ name: '조사자', is_admin: false, can_command: false }, 'n1_live', {}), /forbidden/);
  const live = await tools.readTool(admin, 'n1_live', {}) as { recent: unknown[] };
  assert.equal(live.recent.length, 1);
  assert.deepEqual(await tools.readTool(admin, 'query', { sql: 'select count(*)::int as n from n1_requests' }), { rows: [{ n: 1 }], truncated: false });
});

test('12-17 대시보드 읽기: overview·dashboard = 웹과 같은 값, 폴리곤 없이 바운더리는 {cols, rows}', async (t) => {
  const pg = await makePg();
  t.after(() => pg.close());
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true)`);
  const [{ id }] = await pg.query(`insert into cities (name) values ('제다') returning id`) as { id: number }[];
  await pg.query(`insert into boundaries (city_id, bid, polygon, length_m, assignee) values ($1, 'ZD_001', '[[[0,0],[1,0],[1,1],[0,0]]]', 1200, '배준호'), ($1, 'ZD_002', '[[[0,0],[1,0],[1,1],[0,0]]]', 800, null)`, [id]);
  const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', GOOGLE_REFRESH_TOKEN: 'r', TOKEN_SECRET: 'x'.repeat(43) };
  const tools = makeTools(env, pg.fetch, () => {}, pg.transaction as Begin, () => new Date('2026-12-17T09:00:00Z'));
  const admin = { name: '배준호', is_admin: true, can_command: true };

  const d = await tools.readTool(admin, 'dashboard', { city_id: id }) as { city_id: number; boundaries: { cols: string[]; rows: unknown[][] } };
  assert.equal(Number(d.city_id), id);
  const { cols, rows } = d.boundaries;
  assert.ok(cols.includes('bid') && cols.includes('status') && cols.includes('length_m') && !cols.includes('polygon'));
  assert.deepEqual(rows.map((r) => r[cols.indexOf('bid')]).sort(), ['ZD_001', 'ZD_002']);
  assert.equal(JSON.stringify(d).includes('polygon'), false);
  const o = await tools.readTool(admin, 'overview', {});
  assert.ok(JSON.stringify(o).includes('제다') && !JSON.stringify(o).includes('polygon'));

  // 12-17 report(위클리 계산법) · docs
  await pg.query(`update boundaries set status_auto = '완료', end_auto = '2026-12-17', rk4_length_m = 200 where bid = 'ZD_001'`);
  const one = await tools.readTool(admin, 'report', { city_id: id }) as { city: string; computed: boolean; 누적: Record<string, string>; 그날: Record<string, unknown> };
  assert.equal(one.city, '제다');
  assert.equal(one.computed, false);
  assert.deepEqual(one.누적, { 메인도로_km: '0.20', 골목길_km: '1.00', 완료_km: '1.20', 총연장_km: '2.00', 진행률: '60.0%' });
  assert.equal(one.그날.합계_km, '1.20');
  const all = await tools.readTool(admin, 'report', {}) as { 전체_계산_완료: boolean; 합계: Record<string, string>; 도시: unknown[] };
  assert.equal(all.도시.length, 1);
  assert.equal(all.합계.그날_합계_km, '1.20');
  assert.equal(all.전체_계산_완료, false);
  assert.match(await tools.readTool(admin, 'docs', { name: '연장' }) as string, /위클리/);
});

test('12-17 compact: 같은 모양 객체 배열만 표로, 화면용 칸은 뺀다', () => {
  assert.deepEqual(compact({ a: [{ x: 1, created_at: 't' }, { x: 2 }], poly_rev: 'r', one: [{ x: 1 }] }),
    { a: { cols: ['x', 'created_at'], rows: [[1, 't'], [2, null]] }, one: [{ x: 1 }] });
});

test('12-16 위클리 캡처: 등록된 사람 누구나 — GitHub 러너에 weekly_shot(방·도시·날짜·종류), 도시 목록', async (t) => {
  const sent: { event_type: string; client_payload: Record<string, unknown> }[] = [];
  const github = async (url: string | URL | Request, init?: RequestInit) => {
    assert.ok(String(url).startsWith('https://api.github.com/repos/owner/repo/dispatches'));
    sent.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 204 });
  };
  const pg = await makePg(github as never);
  t.after(() => pg.close());
  await pg.query(`insert into cities (name) values ('제다'), ('리야드')`);
  const env = { SUPABASE_URL: 'https://proj.supabase.test', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, GITHUB_REPO: 'owner/repo', GITHUB_TOKEN: 'ghp_x' };
  const tools = makeTools(env, pg.fetch, () => {}, pg.transaction as Begin, () => new Date('2026-12-16T09:00:00Z'));
  const cities = await tools.cities();
  assert.deepEqual(cities.map((c) => c.name), ['리야드', '제다']);
  assert.ok(cities.every((c) => typeof c.id === 'number')); // 운영 DB는 bigint를 글자로 — 숫자로 바꿔 둔다
  const surveyor = { name: '조사자', is_admin: false, can_command: false };
  const r = await tools.runCommand(surveyor, 'weekly_shot', { day: '2026-12-15', city: cities[1].id, tabs: ['main', 'alley'], cities }, -500);
  assert.match(r, /위클리 캡처를 맡겼습니다 — 2026-12-15 · 제다 · 메인도로·골목길/);
  assert.deepEqual(sent, [{ event_type: 'weekly_shot', client_payload: { chat: -500, city_id: cities[1].id, day: '2026-12-15', tabs: 'main,alley' } }]);
  assert.match(await tools.runCommand(surveyor, 'weekly_shot', { day: '2026-12-15', city: cities[1].id, tabs: [] }, -500), /골라 주세요/);
  assert.equal(sent.length, 1);

  // 12-16 PC로 받기: 요청 줄이 생기고, 위클리는 러너에 pc_job으로(채팅 대신 PC로), 남의 PC는 관리자만
  await pg.query(`insert into users (name, pin_entry, is_admin) values ('조사자', 'y', false), ('배준호', 'x', true)`);
  assert.match(await tools.runCommand(surveyor, 'pc_get', { day: '2026-12-15', kind: 'etc', target: '조사자', folder: null }, 1002),
    /ETC 병합본 → 조사자 PC\(받는 곳\) 요청 \d+번\. ⚠ 그 PC 업로더가 지금 꺼져/);
  assert.match(await tools.runCommand(surveyor, 'pc_get', { day: '2026-12-15', kind: 'etc', target: '배준호' }, 1002), /권한이 없습니다/);
  assert.match(await tools.runCommand(surveyor, 'pc_get', { day: '2026-12-15', kind: 'etc', folder: '보고서' }, 1002), /드라이브부터/);
  const w = await tools.runCommand({ name: '배준호', is_admin: true, can_command: true }, 'pc_get',
    { day: '2026-12-15', kind: 'weekly', target: '조사자', folder: 'D:\\보고서', city: cities[1].id, tabs: ['alley'] }, -500);
  assert.match(w, /위클리 캡처 → 조사자 PC\(D:\\보고서\)/);
  const rows = await pg.query(`select target, kind, folder, files_expected, requested_by from pc_jobs order by id`);
  assert.deepEqual(rows, [{ target: '조사자', kind: 'etc', folder: null, files_expected: 0, requested_by: '조사자' },
    { target: '조사자', kind: 'weekly', folder: 'D:\\보고서', files_expected: 1, requested_by: '배준호' }]);
  assert.deepEqual(sent.at(-1)!.client_payload, { chat: -500, city_id: cities[1].id, day: '2026-12-15', tabs: 'alley', pc_job: 2 });
});
