// 37차: 역할(현장 조사자) · 현황 비고 [현장 완료] · 업로더 창 바운더리 완료 · compute_record 3구분·현장 조사자 상태 동결.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const E1 = await pinEntry('1111');
const E2 = await pinEntry('2222', 'cd'.repeat(16));
const SEED_ENV: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: E1, 김봉근: E2 }) };
const POLYGON = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);
const TODAY = '2026-11-05'; // handler now = 2026-11-05T09:00Z → 리야드 12:00
const quiet = () => {};

type Setup = { pg: Pg; city: number; call: (body: Record<string, unknown>, who: string) => Promise<{ status: number; body: any }> };

async function setup(t: TestContext): Promise<Setup> {
  resetTokenCache();
  const pg = await makePg();
  t.after(() => pg.close());
  const handler = makeHandler(SEED_ENV, pg.fetch, () => new Date('2026-11-05T09:00:00Z'), quiet);
  const raw = async (body: Record<string, unknown>, token?: string) => {
    const res = await handler(new Request('https://x.test/', {
      method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  };
  await raw({ action: 'names' }); // 빈 표 → SURVEYOR_PINS(배준호 소유자·관리자, 김봉근 조사자)
  await pg.query(`insert into users (name, pin_entry, is_field) values ('말릭1', $1, true)`, [E2]);
  const [{ id }] = (await pg.query("insert into cities (name) values ('시') returning id")) as { id: number }[];
  await pg.query(
    `insert into boundaries (city_id, bid, polygon, status_auto, assignee) values
       ($1, 'A1', $2::jsonb, '진행예정', '김봉근'), ($1, 'F1', $2::jsonb, '진행예정', '말릭1'), ($1, 'X1', $2::jsonb, '진행예정', null)`,
    [id, POLYGON],
  );
  const entry: Record<string, string> = { 배준호: E1, 김봉근: E2, 말릭1: E2 };
  return { pg, city: id, call: async (body, who) => raw(body, await tokenFor(SEED_ENV, who, entry[who])) };
}

const bRow = async (pg: Pg, city: number, bid: string) =>
  ((await pg.query(`select b.*, public.manual_done_day(b)::text as mdd, b.end_manual::text as end_m, public.eff_status(b) as st
                      from boundaries as b where city_id = $1 and bid = $2`, [city, bid])) as Record<string, any>[])[0];

test('role_field_surveyor: user_save field — 관리자만, 조사자여야, 목록·me에 is_field', async (t) => {
  const s = await setup(t);
  assert.equal((await s.call({ action: 'user_save', name: '김봉근', admin: false, is_surveyor: true, active: true, field: true }, '김봉근')).status, 403);
  const bad = await s.call({ action: 'user_save', name: '김봉근', admin: false, is_surveyor: false, active: true, field: true }, '배준호');
  assert.equal(bad.status, 400);
  assert.equal((await s.call({ action: 'user_save', name: '김봉근', admin: false, is_surveyor: true, active: true, field: 'yes' }, '배준호')).status, 400);
  const ok = await s.call({ action: 'user_save', name: '김봉근', admin: false, is_surveyor: true, active: true, field: true }, '배준호');
  assert.deepEqual(ok.body, { name: '김봉근', is_admin: false, is_surveyor: true, active: true, is_field: true, is_viewer: false });
  // field 없이 저장 = 그대로, 조사자를 끄면 현장 조사자도 꺼진다
  const keep = await s.call({ action: 'user_save', name: '김봉근', admin: false, is_surveyor: true, active: true }, '배준호');
  assert.equal(keep.body.is_field, true);
  assert.equal((await s.call({ action: 'me' }, '김봉근')).body.is_field, true);
  const off = await s.call({ action: 'user_save', name: '김봉근', admin: false, is_surveyor: false, active: true }, '배준호');
  assert.equal(off.body.is_field, false);
  // [추가]에서 역할 고르기
  const add = await s.call({ action: 'user_save', name: '우스만', admin: false, is_surveyor: true, active: true, field: true, pin: '1234', create: true }, '배준호');
  assert.deepEqual(add.body, { name: '우스만', is_admin: false, is_surveyor: true, active: true, is_field: true, is_viewer: false });
  const users = (await s.call({ action: 'users' }, '배준호')).body.users;
  assert.deepEqual(users.map((u: any) => [u.name, u.is_field]), [['김봉근', false], ['말릭1', true], ['배준호', false], ['우스만', true]]);
});

test('field_done_checkbox: 관리자·담당자만, 현장 조사자 바운더리만, 현황 행에 보임', async (t) => {
  const s = await setup(t);
  const dash = (await s.call({ action: 'dashboard', city_id: s.city }, '김봉근')).body;
  const byBid = Object.fromEntries(dash.boundaries.map((b: any) => [b.bid, b]));
  assert.equal(byBid.F1.assignee_field, true);
  assert.equal(byBid.A1.assignee_field, false);
  assert.equal(byBid.F1.field_done, false);
  // 다른 조사자는 못 바꿈, 담당자는 바꿈
  assert.equal((await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '김봉근')).status, 403);
  const mine = await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  assert.equal(mine.status, 200);
  assert.equal(mine.body.field_done, true);
  assert.equal(mine.body.field_done_by, '말릭1');
  assert.equal(mine.body.status, '진행중'); // 102차: 현장 완료 = 완료일을 그 날로(완료 아님 — 현장 조사자 바운더리는 완료일이 있어도 진행중)
  assert.equal((await bRow(s.pg, s.city, 'F1')).field_done_manual_off, false);
  // 관리자는 해제 — 사람이 끈 것은 표시(다시 자동 체크 안 함), 현장 조사자 아닌 바운더리는 체크 400
  assert.equal((await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: false }, '배준호')).body.field_done, false);
  assert.equal((await bRow(s.pg, s.city, 'F1')).field_done_manual_off, true);
  assert.equal((await s.call({ action: 'set_field_done', city_id: s.city, bid: 'A1', done: true }, '배준호')).status, 400);
  assert.equal((await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1' }, '배준호')).status, 400);
});

test('uploader_boundaries: 내 담당(관리자는 전부), 끝난 것 빼고, field 표시', async (t) => {
  const s = await setup(t);
  const kim = (await s.call({ action: 'uploader_boundaries' }, '김봉근')).body;
  assert.equal(kim.city_id, s.city);
  assert.equal(kim.today, TODAY);
  assert.deepEqual(kim.boundaries.map((b: any) => [b.bid, b.field]), [['A1', false]]);
  const admin = (await s.call({ action: 'uploader_boundaries', city_id: s.city }, '배준호')).body;
  assert.deepEqual(admin.boundaries.map((b: any) => [b.bid, b.field]), [['A1', false], ['F1', true], ['X1', false]]);
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  // A4-1: 현장 조사자 계정 — 이미 체크된 것도 보여 준다(field_done = 체크된 채 보이기만)
  assert.deepEqual((await s.call({ action: 'uploader_boundaries' }, '말릭1')).body.boundaries.map((b: any) => [b.bid, b.field, b.field_done]),
    [['F1', true, true]]);
  await s.call({ action: 'set_status', city_id: s.city, bid: 'A1', status: '완료' }, '김봉근');
  assert.deepEqual((await s.call({ action: 'uploader_boundaries' }, '김봉근')).body.boundaries, []); // 완료된 것은 빠진다
  assert.equal((await s.call({ action: 'uploader_boundaries', city_id: 999 }, '김봉근')).status, 404);
});

test('b113_uploader_boundaries_bids: rst에서 알아본 bid만 — 모든 도시에서 도시 이름 붙여, 내 담당만(관리자는 전부), 대소문자 그대로', async (t) => {
  const s = await setup(t);
  const [{ id: city2 }] = (await s.pg.query("insert into cities (name) values ('둘') returning id")) as { id: number }[];
  await s.pg.query(`insert into boundaries (city_id, bid, polygon, status_auto, assignee) values ($1, 'B7', $2::jsonb, '진행중', '김봉근')`,
    [city2, POLYGON]);
  const kim = (await s.call({ action: 'uploader_boundaries', bids: ['A1', 'B7', 'X1', 'a1', 'NONE'] }, '김봉근')).body;
  assert.deepEqual(kim.boundaries.map((b: any) => [b.city_id, b.city, b.bid]), [[s.city, '시', 'A1'], [city2, '둘', 'B7']]);
  assert.equal(kim.today, TODAY);
  const admin = (await s.call({ action: 'uploader_boundaries', bids: ['X1', 'F1'] }, '배준호')).body;
  assert.deepEqual(admin.boundaries.map((b: any) => [b.bid, b.field]), [['F1', true], ['X1', false]]);
  assert.equal((await s.call({ action: 'uploader_boundaries', bids: [] }, '김봉근')).status, 400);
  assert.equal((await s.call({ action: 'uploader_boundaries', bids: 'A1' }, '김봉근')).status, 400);
});

test('b178_uploader_take: others면 남의 담당·미배정도(mine=false), 내 이름으로 바꾸면 현황 담당자도 바뀜, 끝난 것은 400', async (t) => {
  const s = await setup(t);
  const list = (await s.call({ action: 'uploader_boundaries', bids: ['A1', 'F1', 'X1'], others: true }, '김봉근')).body;
  assert.deepEqual(list.boundaries.map((b: any) => [b.bid, b.assignee, b.mine]), [['A1', '김봉근', true], ['F1', '말릭1', false], ['X1', null, false]]);
  // others 없으면(v37) 예전 그대로
  assert.deepEqual((await s.call({ action: 'uploader_boundaries', bids: ['A1', 'F1'] }, '김봉근')).body.boundaries.map((b: any) => b.bid), ['A1']);
  const r = await s.call({ action: 'uploader_take', city_id: s.city, bid: 'F1' }, '김봉근');
  assert.equal(r.status, 200);
  assert.equal(r.body.assignee, '김봉근');
  const dash = (await s.call({ action: 'dashboard', city_id: s.city }, '배준호')).body;
  assert.equal(dash.boundaries.find((b: any) => b.bid === 'F1').assignee, '김봉근');
  assert.equal((await bRow(s.pg, s.city, 'F1')).week, null);
  // 바꾼 뒤엔 내 것 — 완료할 수 있다
  assert.deepEqual((await s.call({ action: 'boundaries_finish', city_id: s.city, bids: ['F1'], day: TODAY }, '김봉근')).body.done, ['F1']);
  // 178차 v42: others면 완료된 것도 시작일·완료일과 함께(수동 완료 처리에서 되돌릴 수 있게), 없으면 예전처럼 뺀다
  const after = (await s.call({ action: 'uploader_boundaries', bids: ['F1'], others: true }, '김봉근')).body.boundaries;
  assert.deepEqual(after.map((b: any) => [b.bid, b.status, b.end_date]), [['F1', '완료', TODAY]]);
  assert.deepEqual((await s.call({ action: 'uploader_boundaries', bids: ['F1'] }, '김봉근')).body.boundaries, []);
  assert.equal((await s.call({ action: 'uploader_take', city_id: s.city, bid: 'F1' }, '말릭1')).status, 400); // 끝난 것
  assert.equal((await s.call({ action: 'uploader_take', city_id: s.city, bid: 'NONE' }, '김봉근')).status, 404);
  assert.equal((await s.call({ action: 'uploader_take', city_id: s.city }, '김봉근')).status, 400);
});

test('boundaries_finish: 고른 날로 사람 완료(114차: 현장 조사자도 완료 + 현장 완료), 남의 것·날짜 범위', async (t) => {
  const s = await setup(t);
  const r = await s.call({ action: 'boundaries_finish', city_id: s.city, bids: ['A1', 'X1'], day: '2026-11-03' }, '김봉근');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { done: ['A1'], failed: [{ bid: 'X1', error: 'forbidden' }], video: [], video_failed: [] });
  const a1 = await bRow(s.pg, s.city, 'A1');
  assert.equal(a1.st, '완료');
  assert.equal(a1.mdd, '2026-11-03'); // 지난 날 → 그 날이 사람 완료일(늦은 완료 따라잡기가 그 날을 다시 계산)
  assert.equal(a1.end_m, '2026-11-03');
  const late = (await s.pg.query("select compute_late_manual_days('2026-10-20', $1) as v", [TODAY])) as { v: unknown[] }[];
  assert.deepEqual(late[0].v, [{ day: '2026-11-03', city_id: s.city, bid: 'A1' }]);
  // 114차: 현장 조사자 바운더리도 그 날로 사람 완료 + 현장 완료(누가 = 고른 사람)
  const f = await s.call({ action: 'boundaries_finish', city_id: s.city, bids: ['F1'], day: TODAY }, '말릭1');
  assert.deepEqual(f.body, { done: ['F1'], failed: [], video: [], video_failed: [] });
  const f1 = await bRow(s.pg, s.city, 'F1');
  assert.equal(f1.field_done, true);
  assert.equal(f1.field_done_by, '말릭1');
  assert.deepEqual([f1.st, f1.mdd, f1.end_m], ['완료', TODAY, TODAY]);
  assert.equal(f1.field_done_manual_off, false);
  // 이미 체크된 것을 다시 보내도(관리자) 누가·언제는 안 덮는다
  await s.call({ action: 'boundaries_finish', city_id: s.city, bids: ['F1'], day: '2026-11-03' }, '배준호');
  assert.equal((await bRow(s.pg, s.city, 'F1')).field_done_by, '말릭1');
  // 같은 사람 완료를 나중에 다시 고르면(웹에서 진행중 → 완료) 고른 날은 무시 — 그 행동의 날
  await s.pg.query("update boundaries set status_manual = '진행중', status_manual_at = now() + interval '1 hour' where bid = 'A1'");
  await s.pg.query("update boundaries set status_manual = '완료', status_manual_at = now() + interval '2 hour' where bid = 'A1'");
  assert.notEqual((await bRow(s.pg, s.city, 'A1')).mdd, '2026-11-03');
  // 날짜: 미래·8일 전·달력에 없는 날 → 400
  for (const day of ['2026-11-06', '2026-10-28', '2026-02-30', '20261105']) {
    assert.equal((await s.call({ action: 'boundaries_finish', city_id: s.city, bids: ['A1'], day }, '김봉근')).status, 400, day);
  }
  assert.equal((await s.call({ action: 'boundaries_finish', city_id: s.city, bids: [], day: TODAY }, '김봉근')).status, 400);
});

test('compute_record_split_and_field_check: 3구분 저장·km null은 주행 안 씀·현장 완료 자동 체크(사람이 끈 것은 안 함)', async (t) => {
  const s = await setup(t);
  await s.pg.query("insert into boundaries (city_id, bid, polygon, status_auto, assignee, field_done_manual_off) values ($1, 'F2', $2::jsonb, '진행중', '말릭1', true)",
    [s.city, POLYGON]);
  const [{ v: tg }] = (await s.pg.query('select compute_targets($1) as v', [TODAY])) as { v: any }[];
  assert.deepEqual(tg.cities[0].boundaries.map((b: any) => [b.bid, b.field, b.field_done, b.field_off]),
    [['A1', false, false, false], ['F1', true, false, false], ['F2', true, false, true], ['X1', false, false, false]]);

  const [{ v: run }] = (await s.pg.query("select compute_run_start($1, 'manual', null) as v", [TODAY])) as { v: number }[];
  const rows = [{ bid: 'F1', status: '진행중', done_m: 300, done_rk4_m: 100, start: '2026-11-03', end: null },
                { bid: 'A1', status: '진행중', done_m: 10, done_rk4_m: 0, start: TODAY, end: null }];
  const daily = [{ name: '김봉근', km: null, done_m: 300, main_m: 100, rk4_m: 150, alley_m: 50, done_boundaries: 1 },
                 { name: '말릭1', km: 2.5, done_m: 0, done_boundaries: 0 }];
  const rec = (r: unknown[], d: unknown[]) => s.pg.query('select compute_record($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb)',
    [run, s.city, TODAY, JSON.stringify(r), JSON.stringify(d), '[]']);
  await rec(rows, daily);
  const check = async () => ((await s.pg.query("select compute_field_check($1, $2, $3) as v", [s.city, TODAY, ['F1', 'F2', 'A1']])) as { v: number }[])[0].v;
  const before = await bRow(s.pg, s.city, 'F1');
  assert.equal(await check(), 1);
  const f1 = await bRow(s.pg, s.city, 'F1');
  for (const k of ['done_m', 'done_rk4_m', 'status_auto', 'start_auto', 'end_auto', 'st']) assert.deepEqual(f1[k], before[k], k); // A5-1
  assert.deepEqual([f1.field_done, f1.field_done_by, f1.st], [true, '자동', '진행중']);
  assert.equal(f1.field_done_at.toISOString(), '2026-11-05T09:00:00.000Z'); // 그 날 리야드 12:00
  assert.equal((await bRow(s.pg, s.city, 'F2')).field_done, false); // 사람이 끈 것
  assert.equal((await bRow(s.pg, s.city, 'A1')).field_done, false); // 현장 조사자 바운더리 아님
  // 다시 불러도 같다 — 이미 된 것(사람이 체크한 것 포함)은 안 덮는다
  await s.pg.query("update boundaries set field_done_by = '말릭1' where bid = 'F1'");
  assert.equal(await check(), 0);
  assert.equal((await bRow(s.pg, s.city, 'F1')).field_done_by, '말릭1');

  const dd = await s.pg.query('select name, done_m, main_m, rk4_m, alley_m from daily_done order by name');
  assert.deepEqual(dd, [{ name: '김봉근', done_m: 300, main_m: 100, rk4_m: 150, alley_m: 50 },
                        { name: '말릭1', done_m: 0, main_m: null, rk4_m: null, alley_m: null }]);
  assert.deepEqual(await s.pg.query('select name from daily_km'), [{ name: '말릭1' }]);
  const bad = [{ name: '김봉근', km: null, done_m: 1, rk4_m: -1, done_boundaries: 0 }];
  await assert.rejects(rec([], bad), /bad_request/);
  const dash = (await s.call({ action: 'dashboard', city_id: s.city }, '김봉근')).body;
  assert.deepEqual(dash.daily_done.find((d: any) => d.name === '김봉근'),
    { day: TODAY, name: '김봉근', done_m: 300, done_boundaries: 1, main_m: 100, rk4_m: 150, alley_m: 50 });
});

test('video_note(39차 영상 조사자): 관리자만(조사자·담당자 403), 다듬어 30자, 빈 글 = 지우기, 현장 완료 해제해도 남음', async (t) => {
  const s = await setup(t);
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  for (const who of ['김봉근', '말릭1']) { // 39차 A3-1: 조사자는 담당이어도 못 씀
    assert.equal((await s.call({ action: 'set_video_note', city_id: s.city, bid: 'F1', note: '말릭1' }, who)).status, 403, who);
  }
  const r = await s.call({ action: 'set_video_note', city_id: s.city, bid: 'F1', note: '  영상 2개 확인  ' }, '배준호');
  assert.equal(r.status, 200);
  assert.equal(r.body.video_note, '영상 2개 확인');
  assert.equal(r.body.video_note_by, '배준호');
  assert.ok(r.body.video_note_at);
  assert.ok(r.body.field_done_at);
  assert.equal((await s.call({ action: 'set_video_note', city_id: s.city, bid: 'F1', note: 'x'.repeat(31) }, '배준호')).status, 400); // 39차: 영상 조사자 30자
  assert.equal((await s.call({ action: 'set_video_note', city_id: s.city, bid: 'F1', note: ` ${'가'.repeat(30)}  ` }, '배준호')).status, 200); // 다듬은 길이
  await s.call({ action: 'set_video_note', city_id: s.city, bid: 'F1', note: '영상 2개 확인' }, '배준호');
  assert.equal((await s.call({ action: 'set_video_note', city_id: s.city, bid: 'F1' }, '배준호')).status, 400);
  assert.equal((await s.call({ action: 'set_video_note', city_id: s.city, bid: 'NO', note: 'a' }, '배준호')).status, 404);
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: false }, '배준호');
  const dash = (await s.call({ action: 'dashboard', city_id: s.city }, '말릭1')).body;
  const f1 = dash.boundaries.find((b: any) => b.bid === 'F1');
  assert.equal(f1.field_done, false);
  assert.equal(f1.video_note, '영상 2개 확인'); // 메모는 남는다
  const cleared = await s.call({ action: 'set_video_note', city_id: s.city, bid: 'F1', note: '   ' }, '배준호');
  assert.deepEqual([cleared.body.video_note, cleared.body.video_note_by], [null, null]);
});

test('video_done_and_complete_on: 영상 조사 완료·바운더리 완료 둘 다 관리자·담당자만(A3-1), 현장 완료된 것만', async (t) => {
  const s = await setup(t);
  assert.equal((await s.call({ action: 'set_video_done', city_id: s.city, bid: 'F1', done: true }, '말릭1')).status, 400); // 현장 완료 전
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  // 담당 아닌 조사자: 둘 다 403(메모는 됨 — video_note 테스트)
  assert.equal((await s.call({ action: 'set_video_done', city_id: s.city, bid: 'F1', done: true }, '김봉근')).status, 403);
  assert.equal((await s.call({ action: 'complete_on', city_id: s.city, bid: 'F1', day: TODAY }, '김봉근')).status, 403);
  const v = await s.call({ action: 'set_video_done', city_id: s.city, bid: 'F1', done: true, day: '2026-11-04' }, '말릭1');
  assert.equal(v.status, 200);
  assert.deepEqual([v.body.video_done, v.body.video_done_at, v.body.video_done_by], [true, '2026-11-04', '말릭1']);
  assert.equal((await s.call({ action: 'set_video_done', city_id: s.city, bid: 'F1', done: true, day: '2026-11-06' }, '말릭1')).status, 400);
  assert.equal((await s.call({ action: 'set_video_done', city_id: s.city, bid: 'F1', done: true, day: '2026-10-28' }, '말릭1')).status, 400); // 오늘−7보다 앞(리뷰 M4)
  // 담당자(현장 조사자)는 고른 날로 사람 완료 — 그 날이 사람 완료일
  const c = await s.call({ action: 'complete_on', city_id: s.city, bid: 'F1', day: '2026-11-04' }, '말릭1');
  assert.equal(c.status, 200);
  assert.equal(c.body.status, '완료');
  assert.equal((await bRow(s.pg, s.city, 'F1')).mdd, '2026-11-04');
  // 되돌리기
  const u = await s.call({ action: 'set_video_done', city_id: s.city, bid: 'F1', done: false }, '배준호');
  assert.deepEqual([u.body.video_done, u.body.video_done_at, u.body.video_done_by], [false, null, null]);
});

test('boundaries_finish_video: 영상 조사 목록의 조사자 바운더리를 업로더 창에서 완료할 때 video=true면 영상 조사도', async (t) => {
  const s = await setup(t);
  // A1(조사자 담당)이 영상 조사 목록에 있는 드문 경우(현장 완료 뒤 담당이 바뀜)
  await s.pg.query("update boundaries set field_done = true, field_done_at = now() where bid = 'A1'");
  const r = await s.call({ action: 'boundaries_finish', city_id: s.city, bids: ['A1'], day: TODAY, video: true }, '김봉근');
  assert.deepEqual(r.body, { done: ['A1'], failed: [], video: ['A1'], video_failed: [] });
  const a1 = await bRow(s.pg, s.city, 'A1');
  assert.deepEqual([a1.st, a1.video_done], ['완료', true]);
});

// ---- 38차: 담당이 바뀌면 영상 조사에서 빠지기 · 영상 조사 삭제 ----
const fieldOf = async (pg: Pg, city: number, bid: string) => {
  const r = await bRow(pg, city, bid);
  return [r.field_done, r.field_done_at, r.field_done_by, r.field_done_manual_off, r.video_note, r.video_done];
};

test('b38_assignee_change_clears_field_done: 어느 길로 담당이 바뀌든 현장 완료만 풀린다(메모·영상 조사 완료는 남음)', async (t) => {
  const s = await setup(t);
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  await s.call({ action: 'set_video_note', city_id: s.city, bid: 'F1', note: '메모' }, '배준호');
  await s.call({ action: 'set_video_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  await s.pg.query("update boundaries set field_done_manual_off = true where bid = 'F1'"); // 예전에 사람이 끈 적 있어도
  // 웹 [조사자] 고르기 → 미배정
  const r = await s.call({ action: 'set_assignee', city_id: s.city, bid: 'F1', name: null }, '배준호');
  assert.equal(r.status, 200);
  assert.equal(r.body.field_done, false);
  assert.deepEqual(await fieldOf(s.pg, s.city, 'F1'), [false, null, null, false, '메모', true]); // 새 담당자는 다시 자동 체크될 수 있게
  // 다른 길(일괄 배분·시트 가져오기 등 = 그냥 update)도 같다 — 다른 사람으로
  await s.pg.query("update boundaries set assignee = '말릭1' where bid = 'F1'");
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  await s.pg.query("update boundaries set assignee = '김봉근' where bid = 'F1'");
  assert.deepEqual((await fieldOf(s.pg, s.city, 'F1')).slice(0, 3), [false, null, null]);
  // 담당이 그대로면(다른 칸만 바뀜) 안 건드린다
  await s.pg.query("update boundaries set assignee = '말릭1' where bid = 'F1'");
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  await s.pg.query("update boundaries set assignee = '말릭1', note = 'x' where bid = 'F1'");
  assert.equal((await bRow(s.pg, s.city, 'F1')).field_done, true);
});

test('b38_one_off_fix: 담당이 없거나 현장 조사자가 아닌데 현장 완료인 것은 마이그레이션이 푼다', async (t) => {
  const s = await setup(t);
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  // 트리거 전에 생긴 어긋난 값(37차에 담당을 바꾼 것) — 트리거를 잠시 끄고 만든다
  await s.pg.exec("alter table boundaries disable trigger user; update boundaries set field_done = true, field_done_by = '말릭2' where bid in ('A1', 'X1'); alter table boundaries enable trigger user;");
  await s.pg.exec(readFileSync(new URL('../../../migrations/20261107000300_video_fix.sql', import.meta.url), 'utf8')); // 다시 돌려도 된다
  assert.deepEqual(await fieldOf(s.pg, s.city, 'A1'), [false, null, null, false, null, false]);
  assert.equal((await bRow(s.pg, s.city, 'X1')).field_done, false);
  assert.equal((await bRow(s.pg, s.city, 'F1')).field_done, true); // 현장 조사자 담당은 그대로
});

test('b38_video_remove: 관리자·담당자만, 현장 완료·메모·영상 조사 완료를 지우고 다시 자동 체크 안 함', async (t) => {
  const s = await setup(t);
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  await s.call({ action: 'set_video_note', city_id: s.city, bid: 'F1', note: '메모' }, '배준호');
  await s.call({ action: 'set_video_done', city_id: s.city, bid: 'F1', done: true }, '말릭1');
  assert.equal((await s.call({ action: 'video_remove', city_id: s.city, bid: 'F1' }, '김봉근')).status, 403); // 담당 아닌 조사자
  assert.equal((await s.call({ action: 'video_remove', city_id: s.city, bid: 'NO' }, '배준호')).status, 404);
  assert.equal((await s.call({ action: 'video_remove', city_id: s.city }, '배준호')).status, 400);
  const r = await s.call({ action: 'video_remove', city_id: s.city, bid: 'F1' }, '말릭1');
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.field_done, r.body.video_note, r.body.video_note_by, r.body.video_done, r.body.video_done_at, r.body.video_done_by],
    [false, null, null, false, null, null]);
  const f1 = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([f1.field_done_at, f1.field_done_by, f1.field_done_manual_off, f1.video_note_at], [null, null, true, null]);
  assert.equal(((await s.pg.query("select compute_field_check($1, $2, $3) as v", [s.city, TODAY, ['F1']])) as { v: number }[])[0].v, 0);
  // 사람은 비고에서 다시 체크할 수 있다 · 관리자도 뺄 수 있다
  assert.equal((await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: true }, '말릭1')).body.field_done, true);
  assert.equal((await s.call({ action: 'video_remove', city_id: s.city, bid: 'F1' }, '배준호')).body.field_done, false);
});

test('b102_field_end_is_field_done: 현장 조사자 바운더리는 완료일로 완료 안 됨 — 현장 완료가 그 날로, 둘이 늘 같은 날', async (t) => {
  const s = await setup(t);
  const day = (r: Record<string, any>) => (r.field_done_at ? new Date(r.field_done_at.getTime() + 3 * 3600e3).toISOString().slice(0, 10) : null);
  // 완료일 넣기(현황 날짜 칸) → 진행중 + 현장 완료 11-03
  assert.equal((await s.call({ action: 'set_dates', city_id: s.city, bid: 'F1', which: 'end', date: '2026-11-03' }, '배준호')).status, 200);
  let r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.st, r.field_done, day(r), r.end_m, r.field_done_by], ['진행중', true, '2026-11-03', '2026-11-03', '자동']);
  // 완료일 바꾸면 현장 완료일도
  await s.call({ action: 'set_dates', city_id: s.city, bid: 'F1', which: 'end', date: '2026-11-04' }, '배준호');
  r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.st, day(r), r.end_m], ['진행중', '2026-11-04', '2026-11-04']);
  // 완료일 지우면 현장 완료도 풀림
  await s.call({ action: 'set_dates', city_id: s.city, bid: 'F1', which: 'end', date: null }, '배준호');
  r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.field_done, r.end_m], [false, null]);
  // 완료일 없이 현장 완료 체크(업로더 창 고른 날) → 완료일이 그 날, 상태는 그대로
  await s.pg.query("select public.app_set_field_done('말릭1', $1, 'F1', true, '2026-11-02', '2026-11-05')", [s.city]);
  r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.st, day(r), r.end_m], ['진행중', '2026-11-02', '2026-11-02']);
  // 시트 상태 칸 = 완료(현장 완료), 화면 상태는 진행중
  const cb = ((await s.pg.query('select public.compute_city_boundaries($1) as j', [s.city])) as { j: any[] }[])[0].j;
  const f1 = cb.find((b) => b.bid === 'F1');
  assert.deepEqual([f1.status, f1.sheet_status], ['진행중', '완료']);
  assert.equal(cb.find((b) => b.bid === 'A1').sheet_status, '진행예정');
  // 현장 완료 끄면 같은 날로 묶인 완료일도 지움
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F1', done: false }, '말릭1');
  r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.field_done, r.end_m, r.st], [false, null, '진행예정']);
  // 124차: 시트 가져오기의 '완료' = 현장 조사자 바운더리도 완료(+ 현장 완료), 일반 조사자 바운더리는 그대로 완료
  const imp = await s.call({ action: 'sheet_import', city_id: s.city, rows: [
    { bid: 'F1', assignee: '말릭1', status: '완료', start: null, end: '2026-11-04', note: '' },
    { bid: 'A1', assignee: '김봉근', status: '완료', start: null, end: '2026-11-04', note: '' }], daily: [] }, '배준호');
  assert.equal(imp.status, 200);
  r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.st, r.manual_done, r.field_done, day(r)], ['완료', true, true, '2026-11-04']);
  assert.equal((await bRow(s.pg, s.city, 'A1')).st, '완료');
  // 상태 「완료」를 직접 고르면 완료(현장 완료는 그대로)
  await s.call({ action: 'set_status', city_id: s.city, bid: 'F1', status: '완료' }, '배준호');
  r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.st, r.field_done, r.end_m], ['완료', true, '2026-11-04']);
});

test('b102_field_city_progress: 현장 조사자 바운더리(완료 전)는 도시 진행률에 RK4 몫만, 조사자별(대시보드 행 done_m)은 전부', async (t) => {
  const s = await setup(t);
  await s.pg.query(`update boundaries set length_m = 1000, done_m = 300, done_rk4_m = 0 where city_id = $1 and bid = 'A1'`, [s.city]);
  await s.pg.query(`update boundaries set length_m = 2000, done_m = 1500, done_rk4_m = 200 where city_id = $1 and bid = 'F1'`, [s.city]);
  const ov = ((await s.pg.query("select public.app_overview('배준호', false) as j")) as { j: any }[])[0].j;
  const row = ov.rows.find((r: any) => r.id === s.city);
  assert.equal(row.done_m, 0); // 119차: 골목길 미완료(A1 300·F1 RK4 200)는 안 셈
  assert.equal(row.boundaries.find((b: any) => b.bid === 'F1').done_m, 200);
  const sum = ((await s.pg.query("select public.api_summary('시') as j")) as { j: any }[])[0].j;
  assert.equal(sum.done_m, 0);
  // 119차-2: RK4 조사 연장은 따로 — 완료 전에 센 RK4(현장 조사자 F1 200)까지
  assert.deepEqual([row.rk4_m, sum.rk4_m], [200, 200]);
  const dash = await s.call({ action: 'dashboard', city_id: s.city }, '배준호');
  const f1 = dash.body.boundaries.find((b: any) => b.bid === 'F1');
  assert.deepEqual([f1.done_m, f1.done_rk4_m, f1.assignee_field], [1500, 200, true]); // 조사자별 진행률은 1500
  // 완료가 되면 도시도 연장 전부
  await s.call({ action: 'set_status', city_id: s.city, bid: 'F1', status: '완료' }, '배준호');
  const ov2 = ((await s.pg.query("select public.app_overview('배준호', false) as j")) as { j: any }[])[0].j;
  assert.equal(ov2.rows.find((r: any) => r.id === s.city).done_m, 2000);
  assert.equal(ov2.rows.find((r: any) => r.id === s.city).rk4_m, 200); // 완료인데 RK4 연장 모름 → 센 done_rk4_m
  await s.pg.query(`update boundaries set rk4_length_m = 400 where city_id = $1 and bid = 'F1'`, [s.city]);
  const ovr = ((await s.pg.query("select public.app_overview('배준호', false) as j")) as { j: any }[])[0].j;
  assert.equal(ovr.rows.find((r: any) => r.id === s.city).rk4_m, 400); // 완료 = 그 바운더리 RK4 연장(kpiSplit 완료 RK4와 같게)
  // 메인도로 미완료는 그대로 부분 완료(done_m)를 센다
  await s.pg.query(`update boundaries set kind = 'main' where city_id = $1 and bid = 'A1'`, [s.city]);
  const ov3 = ((await s.pg.query("select public.app_overview('배준호', false) as j")) as { j: any }[])[0].j;
  assert.equal(ov3.rows.find((r: any) => r.id === s.city).done_m, 2000 + 300);
  assert.equal(ov3.rows.find((r: any) => r.id === s.city).rk4_m, 400); // 메인도로는 RK4 조사 연장 0
});

test('b102_codex_field_end_transitions: 담당 해제·계정 끄기·시트 왕복·시트로 담당+완료', async (t) => {
  const s = await setup(t);
  const setEnd = (bid: string, date: string | null) => s.call({ action: 'set_dates', city_id: s.city, bid, which: 'end', date }, '배준호');
  // 계정을 꺼도(활성 아님) 현장 조사자 바운더리의 완료일은 완료가 아니다
  await setEnd('F1', '2026-11-03');
  await s.pg.query("update users set active = false where name = '말릭1'");
  assert.equal((await bRow(s.pg, s.city, 'F1')).st, '진행중');
  await s.pg.query("update users set active = true where name = '말릭1'");
  // 담당 해제 → 현장 완료와 묶인 완료일도 풀린다(완료로 안 바뀜)
  assert.equal((await s.call({ action: 'set_assignee', city_id: s.city, bid: 'F1', name: null }, '배준호')).status, 200);
  let r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.st, r.field_done, r.end_m], ['진행예정', false, null]);
  // 시트로 담당(현장 조사자)+완료+완료일을 한 번에 → 첫 적용에서 완료 + 현장 완료(그 날) — 124차
  const rows = [{ bid: 'F1', assignee: '말릭1', status: '완료', start: null, end: '2026-11-04', note: '' }];
  assert.equal((await s.call({ action: 'sheet_import', city_id: s.city, rows, daily: [] }, '배준호')).status, 200);
  r = await bRow(s.pg, s.city, 'F1');
  const day = new Date(r.field_done_at.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
  assert.deepEqual([r.st, r.field_done, day, r.end_m], ['완료', true, '2026-11-04', '2026-11-04']);
  // 자동 시작일 + 「완료」를 고른 뒤 보이는 값 그대로 시트를 다시 가져와도 완료 유지
  await s.pg.query("update boundaries set start_auto = '2026-11-01', start_auto_at = now() - interval '1 hour' where city_id = $1 and bid = 'F1'", [s.city]);
  await s.call({ action: 'set_status', city_id: s.city, bid: 'F1', status: '완료' }, '배준호');
  assert.equal((await bRow(s.pg, s.city, 'F1')).st, '완료');
  const again = [{ bid: 'F1', assignee: '말릭1', status: '완료', start: '2026-11-01', end: '2026-11-04', note: '' }];
  assert.equal((await s.call({ action: 'sheet_import', city_id: s.city, rows: again, daily: [] }, '배준호')).status, 200);
  r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.st, r.start_manual], ['완료', null]);
});

test('b102_codex2: 일반 조사자+완료 시트가 완료일을 지우지 않음 · 계정 끈 뒤 완료일 수정도 현장 완료와 묶임', async (t) => {
  const s = await setup(t);
  const setEnd = (bid: string, date: string | null) => s.call({ action: 'set_dates', city_id: s.city, bid, which: 'end', date }, '배준호');
  await setEnd('F1', '2026-11-03');
  const rows = [{ bid: 'F1', assignee: '김봉근', status: '완료', start: null, end: '2026-11-03', note: '' }];
  assert.equal((await s.call({ action: 'sheet_import', city_id: s.city, rows, daily: [] }, '배준호')).status, 200);
  let r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.st, r.end_m, r.assignee], ['완료', '2026-11-03', '김봉근']);
  // 계정 끈 현장 조사자: 완료일 수정 → 현장 완료일도 따라감 → 담당 해제하면 묶인 완료일이 풀려 완료로 안 바뀜
  await setEnd('A1', null);
  await s.call({ action: 'set_assignee', city_id: s.city, bid: 'A1', name: '말릭1' }, '배준호');
  await setEnd('A1', '2026-11-03');
  await s.pg.query("update users set active = false where name = '말릭1'");
  await setEnd('A1', '2026-11-04');
  r = await bRow(s.pg, s.city, 'A1');
  const day = new Date(r.field_done_at.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
  assert.deepEqual([r.st, day], ['진행중', '2026-11-04']);
  await s.call({ action: 'set_assignee', city_id: s.city, bid: 'A1', name: null }, '배준호');
  r = await bRow(s.pg, s.city, 'A1');
  assert.deepEqual([r.st === '완료', r.end_m], [false, null]);
});

// ---- 114차: 현장 조사자 바운더리도 완료 + 완료되면 현장 완료 · 지금까지 현장 완료된 것 완료로 ----
const riyadh = (d: Date | null) => (d ? new Date(d.getTime() + 3 * 3600e3).toISOString().slice(0, 10) : null);

test('b114_field_complete_checks_field_done: 자동 완료·상태 고르기 → 현장 완료(누가·그 날), 끈 적 있어도 완료면 체크, 완료 뒤 끄면 그대로', async (t) => {
  const s = await setup(t);
  await s.pg.query("insert into boundaries (city_id, bid, polygon, status_auto, assignee, field_done_manual_off) values ($1, 'F2', $2::jsonb, '진행중', '말릭1', true)",
    [s.city, POLYGON]);
  // 자동 완료(compute_record) — 엔진이 이제 현장 조사자 바운더리도 「완료」를 낸다
  const [{ v: run }] = (await s.pg.query("select compute_run_start($1, 'manual', null) as v", [TODAY])) as { v: number }[];
  const rows = [{ bid: 'F1', status: '완료', done_m: 300, done_rk4_m: 100, start: '2026-11-03', end: TODAY }];
  await s.pg.query('select compute_record($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb)',
    [run, s.city, TODAY, JSON.stringify(rows), '[]', '[]']);
  let r = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([r.st, r.field_done, r.field_done_by, riyadh(r.field_done_at)], ['완료', true, '자동', TODAY]);
  // 상태 고르기 「완료」(사람이 현장 완료를 끈 적 있는 바운더리도) → 현장 완료 = 고른 사람, 끈 표시도 풂
  await s.call({ action: 'set_status', city_id: s.city, bid: 'F2', status: '완료' }, '말릭1');
  r = await bRow(s.pg, s.city, 'F2');
  assert.deepEqual([r.st, r.field_done, r.field_done_by, riyadh(r.field_done_at), r.field_done_manual_off],
    ['완료', true, '말릭1', TODAY, false]);
  // 완료 뒤 현장 완료를 끄면 그대로 꺼진다(다시 켜지 않음) · 일반 조사자 바운더리는 현장 완료 없음
  await s.call({ action: 'set_field_done', city_id: s.city, bid: 'F2', done: false }, '말릭1');
  r = await bRow(s.pg, s.city, 'F2');
  assert.deepEqual([r.st, r.field_done], ['완료', false]);
  await s.call({ action: 'set_status', city_id: s.city, bid: 'A1', status: '완료' }, '김봉근');
  assert.equal((await bRow(s.pg, s.city, 'A1')).field_done, false);
  // 이미 현장 완료(다른 날·다른 사람)였으면 완료해도 누가·언제는 그대로
  await s.pg.query("update boundaries set assignee = '말릭1' where city_id = $1 and bid = 'X1'", [s.city]);
  await s.pg.query("select public.app_set_field_done('배준호', $1, 'X1', true, '2026-11-02', $2)", [s.city, TODAY]);
  await s.call({ action: 'set_status', city_id: s.city, bid: 'X1', status: '완료' }, '말릭1');
  r = await bRow(s.pg, s.city, 'X1');
  assert.deepEqual([r.st, r.field_done_by, riyadh(r.field_done_at)], ['완료', '배준호', '2026-11-02']);
});

test('b114_backfill_field_done_to_complete: 현장 완료인데 완료 아닌 것 → 현장 완료 날로 사람 완료, 완료·현장 완료 아님은 그대로, 다시 돌려도 같음', async (t) => {
  const s = await setup(t);
  const sql = readFileSync(new URL('../../../migrations/20261124000600_field_complete.sql', import.meta.url), 'utf8');
  const backfill = sql.slice(sql.indexOf('-- 4) 한 번 고치기(다시 돌려도 같음)'));
  await s.pg.query(`insert into boundaries (city_id, bid, polygon, status_auto, assignee) values
                      ($1, 'F2', $2::jsonb, '진행중', '말릭1'), ($1, 'F3', $2::jsonb, '진행중', '말릭1')`, [s.city, POLYGON]);
  // F1: 현장 완료 11-03(완료일 묶임, 진행중) · F2: 이미 완료 · F3: 현장 완료 아님
  await s.pg.query("select public.app_set_field_done('말릭1', $1, 'F1', true, '2026-11-03', $2)", [s.city, TODAY]);
  await s.call({ action: 'set_status', city_id: s.city, bid: 'F2', status: '완료' }, '배준호');
  const f2Before = await bRow(s.pg, s.city, 'F2');
  assert.deepEqual([(await bRow(s.pg, s.city, 'F1')).st, f2Before.st], ['진행중', '완료']);
  await s.pg.query(backfill);
  const f1 = await bRow(s.pg, s.city, 'F1');
  assert.deepEqual([f1.st, f1.end_m, f1.mdd, f1.manual_done, f1.manual_by, f1.field_done, riyadh(f1.field_done_at)],
    ['완료', '2026-11-03', '2026-11-03', true, '말릭1', true, '2026-11-03']);
  const view = ((await s.pg.query("select end_date::text as e, status from v_boundaries where city_id = $1 and bid = 'F1'", [s.city])) as any[])[0];
  assert.deepEqual([view.status, view.e], ['완료', '2026-11-03']);
  const f2 = await bRow(s.pg, s.city, 'F2');
  assert.deepEqual([f2.st, f2.end_m, f2.status_manual_at, f2.manual_done_on], ['완료', f2Before.end_m, f2Before.status_manual_at, f2Before.manual_done_on]);
  const f3 = await bRow(s.pg, s.city, 'F3');
  assert.deepEqual([f3.st, f3.status_manual, f3.field_done], ['진행중', null, false]);
  // 다시 돌려도 같다
  await s.pg.query(backfill);
  assert.deepEqual((await bRow(s.pg, s.city, 'F1')).status_manual_at, f1.status_manual_at);
  // 늦은 완료 따라잡기가 그 날을 준다(rst 보관 7일 안만 다시 계산)
  const late = (await s.pg.query("select compute_late_manual_days('2026-10-20', $1) as v", [TODAY])) as { v: any[] }[];
  assert.ok(late[0].v.some((x) => x.bid === 'F1' && x.day === '2026-11-03'));
});

test('b125_sheet_done_day: 시트 완료일 = 사람 완료일, 지난 날이면 기록된 것으로(오늘 실적·따라잡기에 안 잡힘), 다시 가져와도 같음', async (t) => {
  const s = await setup(t);
  const dd = async (bid: string) => ((await s.pg.query(`select public.manual_done_day(b)::text as d, b.manual_rk4_day::text as k
      from boundaries b where city_id = $1 and bid = $2`, [s.city, bid])) as { d: string; k: string | null }[])[0];
  const today = ((await s.pg.query("select ((now() at time zone 'Asia/Riyadh')::date)::text as d")) as { d: string }[])[0].d;
  const rows = [{ bid: 'A1', assignee: '김봉근', status: '완료', start: '2026-11-01', end: '2026-11-03', note: '' },
    { bid: 'F1', assignee: '말릭1', status: '완료', start: today, end: today, note: '' }];
  for (let k = 0; k < 2; k++) {
    assert.equal((await s.call({ action: 'sheet_import', city_id: s.city, rows, daily: [] }, '배준호')).status, 200);
    assert.deepEqual(await dd('A1'), { d: '2026-11-03', k: '2026-11-03' });
    assert.deepEqual(await dd('F1'), { d: today, k: null }); // 오늘 끝난 것은 오늘 계산이 센다
  }
  const late = ((await s.pg.query("select public.compute_late_manual_days('2026-10-01', '2099-01-01') as j")) as { j: { bid: string }[] }[])[0].j;
  assert.deepEqual(late.map((x) => x.bid), ['F1']);
});
