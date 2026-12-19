// 12-19 비서 묶음 작업 submission_delete(조사DB 삭제) — 진짜 PGlite(마이그레이션 그대로) + FakeDrive + 진짜 compute_record.
// 엔진이 그날 증거 없는 바운더리를 다시 쌓는 것(force)은 tests/test_compute_city.py가 본다 — 여기선 SQL 쪽(지우기·되돌리기·
// compute_rebuild·계산 요청)과 그 뒤 compute_record가 이 사람 몫만 빠진 값을 받는지.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makePg, type Pg } from '../../upload-session/test/pg.ts';
import { env as baseEnv } from '../../upload-session/test/helpers.ts';
import { makeDb } from '../../upload-session/db.ts';
import { makeDriveStorage, type Storage } from '../../upload-session/drive.ts';
import { resetTokenCache, type FetchFn } from '../../upload-session/google_token.ts';
import { HttpError } from '../../upload-session/errors.ts';
import { dbDir, etcDir, rstDir } from '../../upload-session/paths.ts';
import { FakeDrive } from '../../upload-session/test/fake_drive.ts';
import type { Env } from '../../upload-session/auth.ts';
import type { BotUser } from '../handler.ts';
import { makeFull } from '../full/confirm.ts';
import { SUBMISSION_DELETE_TOOL, dayDriveItems, submissionKind } from '../full/submission.ts';
import { errText } from '../tools.ts';

const TODAY = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10); // 리야드 오늘 — SQL now()와 같은 7일 창
const ago = (n: number) => new Date(Date.parse(TODAY) - n * 86400_000).toISOString().slice(0, 10);
const D = ago(1);
const PREV = ago(2);
const ymd = (d: string) => d.replaceAll('-', '');
const ENV: Env = { ...baseEnv(), GITHUB_REPO: 'owner/repo', GITHUB_TOKEN: 'ghp_x' };
const TG = '1001';
const admin: BotUser = { name: '배준호', is_admin: true, can_command: true, full_control: true };
const POLY = JSON.stringify([[[0, 0], [1, 0], [1, 1], [0, 0]]]);

type W = Awaited<ReturnType<typeof rig>>;

async function rig(t: TestContext, who = '김조사') {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const dispatches: { client_payload: { day: string } }[] = [];
  const lose = new Set<string>(); // DB에서 끝난 뒤 응답만 잃는다
  const drop = new Set<string>(); // DB에 닿기 전에 끊긴다(500)
  const fail = new Set<string>(); // 확정 오류(conflict)
  const fetchFn: FetchFn = async (url, init) => {
    if (String(url).startsWith('https://api.github.com/')) {
      dispatches.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }
    const fn = new URL(String(url)).pathname.split('/rest/v1/rpc/')[1] ?? '';
    if (fail.has(fn)) return Response.json({ message: 'conflict' }, { status: 400 });
    if (drop.has(fn)) return new Response('{"message":"boom"}', { status: 500 });
    const res = await pg.fetch(url, init);
    return lose.has(fn) ? new Response('{"message":"boom"}', { status: 500 }) : res;
  };
  const db = makeDb(ENV, fetchFn, () => {});
  const storage = makeDriveStorage(ENV, drive.fetch, () => {});
  await pg.query(`insert into users (name, pin_entry, is_admin, is_surveyor) values ('배준호', 'x', true, false), ('A', 'x', false, true), ($1, 'x', false, true)`, [who]);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('배준호', $1, true, true)`, [TG]);
  await pg.query(`insert into bot_full_control (tg_id, name) values ($1, '배준호') on conflict do nothing`, [TG]);
  const [{ id: city }] = (await pg.query(`insert into cities (name) values ('제다') returning id::int`)) as { id: number }[];
  for (const bid of ['ZD_1', 'ZD_2', 'ZD_3', 'ZD_4', 'ZD_9']) {
    await pg.query(`insert into boundaries (city_id, bid, polygon, length_m) values ($1, $2, $3::jsonb, 1000)`, [city, bid, POLY]);
  }
  const record = async (day: string, rows: unknown[], counted: unknown[]) => {
    const [{ v }] = (await pg.query(`select compute_run_start($1, 'all_done', null) as v`, [day])) as { v: string }[];
    await pg.query('select compute_record($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb)', [Number(v), city, day, JSON.stringify(rows), '[]', JSON.stringify(counted)]);
    await pg.query(`update compute_runs set status = 'ok', finished_at = now() where id = $1`, [Number(v)]); // 러너가 끝냄
  };
  // 묶음 작업이 요청한 계산을 러너가 끝냈다고 치기(대기·도는 계산이 있으면 삭제·되돌리기가 막힌다)
  const finishRuns = () => pg.query(`update compute_runs set status = 'ok', finished_at = now() where status in ('queued', 'running')`);
  const row = (bid: string, status: string, done_m: number, start: string | null, end: string | null = null) => ({ bid, status, done_m, done_rk4_m: 0, start, end });
  const link = (i: number, bid: string, name: string, reason = 'rst') => ({ kind: 'alley', link_idx: i, bid, name, reason });
  // ZD_9: 오래전에 끝남 · ZD_1·ZD_3: A가 앞 날 시작 · D에 who가 ZD_1을 끝내고 ZD_2를 시작 · ZD_4: D에 계산이 켠 현장 완료
  await record(ago(4), [row('ZD_9', '완료', 1000, ago(5), ago(4))], [link(20, 'ZD_9', 'A')]);
  await record(PREV, [row('ZD_1', '진행중', 200, PREV), row('ZD_3', '진행중', 100, PREV)], [link(1, 'ZD_1', 'A'), link(2, 'ZD_1', 'A'), link(10, 'ZD_3', 'A')]);
  await record(D, [row('ZD_1', '완료', 500, PREV, D), row('ZD_2', '진행중', 100, D)],
    [link(3, 'ZD_1', who), link(4, 'ZD_1', who), link(5, 'ZD_1', who, 'done'), link(6, 'ZD_2', who)]);
  await pg.query(`update boundaries set field_done = true, field_done_by = '자동', field_done_at = ($1::date + time '12:00') at time zone 'Asia/Riyadh'
                   where city_id = $2 and bid = 'ZD_4'`, [D, city]);
  await pg.query(`select compute_snapshot_day($1, $2)`, [city, D]);
  await pg.query(`insert into submissions (day, name, state, rst_files) values ($1, $2, '완료', 1), ($3, 'A', '완료', 1)`, [D, who, PREV]);
  await pg.query(`insert into upload_city (name, day, city_id) values ($1, $2, $3)`, [who, D, city]);
  // Drive: 그날 그 사람 세 곳 + 다른 사람 것(그대로여야)
  const dd = ymd(D);
  await storage.putSmall(await storage.ensurePath(dbDir(dd, who)), 'link_md5.txt', 'abc');
  await storage.putSmall(await storage.ensurePath(rstDir(dd, who)), 'ZD_1.txt.rst', 'rst!');
  await storage.putSmall(await storage.ensurePath(etcDir(dd)), `${dd}_${who}_etc.db`, 'etcdb');
  await storage.putSmall(await storage.ensurePath(dbDir(dd, 'A')), 'link_md5.txt', 'a');
  const deps = (s: Storage = storage) => ({ db, storage: s, env: ENV, fetchFn, now: () => new Date() });
  const full = (s: Storage = storage) => makeFull(db, { submission_delete: { def: SUBMISSION_DELETE_TOOL, change: submissionKind(deps(s)) } }, () => {});
  return { pg, db, drive, storage, dispatches, lose, drop, fail, city, who, record, row, full, deps, finishRuns };
}

const q = async <T>(w: W, sql: string, p: unknown[] = []) => (await w.pg.query(sql, p)) as T[];
const subs = async (w: W) => (await q<{ n: number }>(w, `select count(*)::int as n from submissions where day = $1 and name = $2`, [D, w.who]))[0].n;
const trashed = async (w: W) => {
  const out: boolean[] = [];
  for (const it of await everything(w)) out.push(w.drive.files.get(it)!.trashed);
  return out;
};
// 그날 그 사람 Drive 세 곳의 id(휴지통 여부와 상관없이)
async function everything(w: W): Promise<string[]> {
  const dd = ymd(D);
  const files = [...w.drive.files.values()];
  return files.filter((f) => f.name === `${dd}_${w.who}(조사DB)` || (f.name === w.who && f.mimeType.includes('folder')) || f.name === `${dd}_${w.who}_etc.db`).map((f) => f.id);
}
const bnd = async (w: W, bid: string) => (await q<Record<string, unknown>>(w, `select status_auto, done_m, done_auto_day::text, start_auto::text, end_auto::text,
    field_done, field_done_by, status_manual, start_manual::text, end_manual::text from boundaries where city_id = $1 and bid = $2`, [w.city, bid]))[0];
const rebuild = async (w: W) => (await q<{ v: string[] }>(w, `select compute_rebuild_bids($1, $2) as v`, [w.city, D]))[0].v;
const locks = async (w: W) => (await q<{ n: number }>(w, `select count(*)::int as n from upload_rename_locks`))[0].n;
const preview = (w: W, s?: Storage, input: Record<string, unknown> = { day: D, name: w.who }) => w.full(s).preview(admin, 'submission_delete', input, 1001, TG);
const deletes = (w: W) => w.drive.calls.filter((c) => c.method === 'DELETE').length;

test('미리보기: 행·Drive 3개·바운더리·경고, 아무것도 안 바뀜', async (t) => {
  const w = await rig(t);
  const p = await preview(w);
  assert.match(p.text, /조사DB 삭제/);
  assert.match(p.text, /제출 1건/);
  assert.match(p.text, /센 링크 3개/);
  assert.match(p.text, new RegExp(`조사DB/${ymd(D)}/${ymd(D)}_김조사\\(조사DB\\)`));
  assert.match(p.text, new RegExp(`계산용/rst/${ymd(D)}/김조사`));
  assert.match(p.text, new RegExp(`${ymd(D)}_김조사_etc\\.db`));
  assert.match(p.text, /다시 계산할 바운더리 3개: ZD_1, ZD_2, ZD_4/);
  assert.ok(!/ZD_3|ZD_9/.test(p.text), '대상 밖 바운더리는 목록에 없음');
  assert.ok(!/사람이 고친 값/.test(p.text), '사람 값 없으면 그 줄도 없음');
  assert.match(p.text, /되돌리기: 됨/);
  assert.equal(await subs(w), 1);
  assert.deepEqual(await trashed(w), [false, false, false]);
  assert.deepEqual(await rebuild(w), []);
  assert.equal(await locks(w), 0);
  assert.equal(w.dispatches.length, 0);
  assert.equal((await bnd(w, 'ZD_1')).status_auto, '완료');
});

test('실행: 행 삭제, Drive 휴지통 3개, 계산 요청 1번(day=D)', async (t) => {
  const w = await rig(t);
  const p = await preview(w);
  const out = await w.full().execute(admin, p.id, TG);
  assert.match(out, /조사DB를 지웠습니다/, out);
  assert.match(out, /run \d+/);
  assert.equal(await subs(w), 0);
  assert.deepEqual(await q(w, `select count(*)::int as n from upload_city where name = $1`, [w.who]), [{ n: 0 }]);
  // reason 'done'(남은 링크 몫)은 다시 계산이 그날 것을 다시 쓴다 — 여기선 rst·gps만
  assert.deepEqual(await q(w, `select link_idx, reason from counted_links where name = $1 order by link_idx`, [w.who]), [{ link_idx: 5, reason: 'done' }]);
  assert.deepEqual(await trashed(w), [true, true, true]);
  assert.equal(w.drive.files.get((await everything(w))[0])!.trashed, true);
  const other = [...w.drive.files.values()].find((f) => f.name === `${ymd(D)}_A(조사DB)`)!;
  assert.equal(other.trashed, false, '다른 사람 것은 그대로');
  assert.equal(deletes(w), 0, '영구 삭제 없음');
  assert.equal(w.dispatches.length, 1);
  assert.equal(w.dispatches[0].client_payload.day, D);
  assert.deepEqual(await q(w, `select day::text, reason from compute_runs where reason = 'manual'`), [{ day: D, reason: 'manual' }]);
  assert.equal(await locks(w), 0);
  // 다시 쌓을 목록 = 대상 그대로, 대상의 D 이후 날짜별 기록은 지움
  assert.deepEqual(await rebuild(w), ['ZD_1', 'ZD_2', 'ZD_4']);
  assert.deepEqual(await q(w, `select bid from boundary_days where city_id = $1 and day >= $2 order by bid`, [w.city, D]), [{ bid: 'ZD_3' }, { bid: 'ZD_9' }]);
  // 백업
  const kinds = await q<{ tbl: string; n: number }>(w, `select tbl, count(*)::int as n from bot_change_rows where change_id = $1 group by tbl order by tbl`, [p.id]);
  assert.deepEqual(kinds, [{ tbl: 'boundaries', n: 3 }, { tbl: 'boundary_days', n: 3 }, { tbl: 'counted_links', n: 3 }, { tbl: 'submissions', n: 1 }, { tbl: 'upload_city', n: 1 }]);
});

test('바운더리 되돌리기 + D 재계산 = 이 사람 몫만 빠진다', async (t) => {
  const w = await rig(t);
  const before3 = await bnd(w, 'ZD_3');
  const stamp = async (bid: string) => (await q<{ s: unknown }>(w, `select start_auto_at as s from boundaries where city_id = $1 and bid = $2`, [w.city, bid]))[0].s;
  const start1 = await stamp('ZD_1');
  await w.full().execute(admin, (await preview(w)).id, TG);
  assert.deepEqual(await stamp('ZD_1'), start1, '남기는 시작일의 시각은 그대로(사람 값과 겨루는 시각)');
  // 되돌린 자동 칸: 상태·연장·D 이후 날짜만(앞 날 시작일은 그대로)
  assert.deepEqual(await bnd(w, 'ZD_1'), { ...(await bnd(w, 'ZD_1')), status_auto: '진행예정', done_m: 0, done_auto_day: null, end_auto: null, start_auto: PREV });
  assert.equal((await bnd(w, 'ZD_2')).start_auto, null);
  assert.deepEqual(await bnd(w, 'ZD_4'), { ...(await bnd(w, 'ZD_4')), field_done: false, field_done_by: null });
  assert.deepEqual(await bnd(w, 'ZD_3'), before3, '대상 밖은 그대로');
  assert.equal((await bnd(w, 'ZD_9')).status_auto, '완료');
  // 러너의 D 계산(--replay-forward): 목록의 바운더리는 그날 rst 없이 앞 날 링크로 줄을 낸다(엔진 force — pytest가 따로 본다)
  const force = await rebuild(w);
  const rows = force.map((bid) => (bid === 'ZD_1' ? w.row('ZD_1', '진행중', 200, PREV) : w.row(bid, '진행예정', 0, null)));
  await w.record(D, rows, []);
  await w.pg.query(`select compute_rebuild_done($1, $2, $3::text[])`, [w.city, D, force]);
  assert.deepEqual(await bnd(w, 'ZD_1'), { ...(await bnd(w, 'ZD_1')), status_auto: '진행중', done_m: 200, start_auto: PREV, done_auto_day: null, end_auto: null });
  assert.deepEqual(await bnd(w, 'ZD_2'), { ...(await bnd(w, 'ZD_2')), status_auto: '진행예정', done_m: 0, start_auto: null });
  // 이 사람 몫은 남은 링크('done')까지 빠지고 A 몫은 그대로
  assert.deepEqual(await q(w, `select count(*)::int as n from counted_links where name = $1`, [w.who]), [{ n: 0 }]);
  assert.deepEqual(await q(w, `select link_idx from counted_links where name = 'A' order by link_idx`), [{ link_idx: 1 }, { link_idx: 2 }, { link_idx: 10 }, { link_idx: 20 }]);
  assert.deepEqual(await rebuild(w), []);
});

test('사람 값(status_manual·손 시작/완료일·사람 field_done)은 그대로', async (t) => {
  const w = await rig(t);
  await w.pg.query(`update boundaries set status_manual = '진행중', status_manual_at = now(), start_manual = $1, end_manual = $2,
                      field_done = true, field_done_by = '배준호', field_done_at = now() where city_id = $3 and bid = 'ZD_2'`, [PREV, TODAY, w.city]);
  const before = await bnd(w, 'ZD_2');
  const p = await preview(w);
  // 알려진 한계(시각으로 겨룸 — 다시 계산이 자동 시각을 새로 찍음): 지금 이기는 사람 값이 있는 대상을 미리보기에 보인다
  assert.match(p.text, /사람이 고친 값이 있는 바운더리 — 다시 계산 뒤 화면 값 확인 필요: ZD_2$/m);
  await w.full().execute(admin, p.id, TG);
  const after = await bnd(w, 'ZD_2');
  assert.equal(after.status_auto, '진행예정');
  for (const k of ['status_manual', 'start_manual', 'end_manual', 'field_done', 'field_done_by'] as const) assert.equal(after[k], before[k], k);
});

test('ETC 병합 끝난 날·iWizard 포함 날 → 경고 글', async (t) => {
  const w = await rig(t);
  await w.pg.query(`insert into etc_merges (day, status) values ($1, '완료')`, [D]);
  const [{ id }] = await q<{ id: number }>(w, `insert into iwizard_requests (actor, day, names, status) values ('배준호', $1, array[$2::text], 'done') returning id::int`, [D, w.who]);
  const p = await preview(w);
  assert.match(p.text, /ETC 병합을 다시 하세요\(\/merge\)/);
  assert.match(p.text, new RegExp(`iWizard.*#${id}.*되돌릴 수 없음`));
  const out = await w.full().execute(admin, p.id, TG);
  assert.match(out, /\/merge/);
});

test('7일 지난 날 → 미리보기 거절', async (t) => {
  const w = await rig(t);
  await assert.rejects(preview(w, undefined, { day: ago(7), name: w.who }), (e: unknown) => e instanceof HttpError && /7일/.test(e.detail ?? ''));
  await assert.rejects(preview(w, undefined, { day: '2026/12/01', name: w.who }), (e: unknown) => e instanceof HttpError && /YYYY-MM-DD/.test(e.detail ?? ''));
  await assert.rejects(preview(w, undefined, { day: D, name: '없는사람' }), (e: unknown) => e instanceof HttpError && /업로드가 없습니다/.test(e.detail ?? ''));
  await assert.rejects(w.db.rpc('bot_submission_begin', { p_actor: '배준호', p_day: ago(7), p_name: w.who }), (e: unknown) => e instanceof HttpError && e.code === 'bad_request');
  await assert.rejects(w.db.rpc('bot_submission_begin', { p_actor: 'A', p_day: D, p_name: w.who }), (e: unknown) => e instanceof HttpError && e.code === 'forbidden');
});

test('Drive 두 번째 trash 실패 → 첫 번째 untrash, SQL 안 함, 잠금 풀림', async (t) => {
  const w = await rig(t);
  let n = 0;
  const flaky = { ...w.storage, trash: async (id: string) => { if (++n === 2) throw new HttpError(503, 'upstream_busy', 'drive'); return w.storage.trash(id); } } as Storage;
  const p = await preview(w, flaky);
  const out = await w.full(flaky).execute(admin, p.id, TG);
  assert.match(out, /^실패: /);
  assert.match(out, /바뀐 것 없음/);
  assert.deepEqual(await trashed(w), [false, false, false]);
  assert.equal(await subs(w), 1);
  assert.equal((await bnd(w, 'ZD_1')).status_auto, '완료');
  assert.equal(await locks(w), 0);
  assert.equal(w.dispatches.length, 0);
});

test('SQL 실패 → Drive untrash · 응답만 잃었으면 성공 · 모르면 「확인 필요」(Drive 그대로)', async (t) => {
  const w = await rig(t);
  w.fail.add('bot_submission_delete');
  let out = await w.full().execute(admin, (await preview(w)).id, TG);
  assert.match(out, /^실패: .*바뀐 것 없음/);
  assert.deepEqual(await trashed(w), [false, false, false]);
  assert.equal(await subs(w), 1);
  assert.equal(await locks(w), 0);
  w.fail.clear();

  w.drop.add('bot_submission_delete'); // DB에 안 닿음 → 그대로 남음 → 모름
  out = await w.full().execute(admin, (await preview(w)).id, TG);
  assert.match(out, /확인 필요/);
  assert.deepEqual(await trashed(w), [true, true, true], '커밋됐는지 모르면 Drive를 되살리지 않는다');
  assert.equal(await subs(w), 1);
  assert.equal(w.dispatches.length, 0);
  w.drop.clear();
  for (const id of await everything(w)) await w.storage.untrash(id);

  w.lose.add('bot_submission_delete'); // DB에선 끝남 → plan으로 사라진 것을 보고 성공
  out = await w.full().execute(admin, (await preview(w)).id, TG);
  assert.match(out, /조사DB를 지웠습니다/, out);
  assert.equal(await subs(w), 0);
  assert.equal(w.dispatches.length, 1);
});

test('12-19 최종 리뷰 M2: 「확인 필요」 뒤 같은 요청을 다시 하면 남은 기록만 지운다(Drive는 이미 휴지통)', async (t) => {
  const w = await rig(t);
  w.drop.add('bot_submission_delete'); // DB에 안 닿음 → 기록은 남고 Drive는 휴지통 = 갈림
  const out = await w.full().execute(admin, (await preview(w)).id, TG);
  assert.match(out, /확인 필요/);
  assert.match(out, /같은 요청을 다시 하면 남은 기록만 지웁니다/);
  w.drop.clear();
  const p = await preview(w);
  assert.match(p.text, /Drive 휴지통 0개/); // 휴지통 것은 찾기에 안 나온다
  const again = await w.full().execute(admin, p.id, TG);
  assert.match(again, /조사DB를 지웠습니다/, again);
  assert.equal(await subs(w), 0);
  assert.deepEqual(await trashed(w), [true, true, true]);
  assert.deepEqual(await rebuild(w), ['ZD_1', 'ZD_2', 'ZD_4']);
  assert.equal(w.dispatches.length, 1);
  assert.equal(await locks(w), 0);
});

test('12-19 최종 리뷰 M3: Drive 실패·서버 바쁨은 코드 글자 대신 한국어', () => {
  assert.match(errText(new HttpError(502, 'drive_failed')), /Drive/);
  assert.match(errText(new HttpError(503, 'upstream_busy', 'drive')), /잠시 뒤/);
});

test("따옴표 이름 오'길동(2) — Drive 찾기·SQL 정상", async (t) => {
  const w = await rig(t, "오'길동(2)");
  const items = await dayDriveItems(w.storage, ymd(D), w.who);
  assert.equal(items.length, 3);
  assert.ok(items.some((i) => i.folder && i.files === 1));
  const out = await w.full().execute(admin, (await preview(w)).id, TG);
  assert.match(out, /조사DB를 지웠습니다/, out);
  assert.equal(await subs(w), 0);
  assert.deepEqual(await trashed(w), [true, true, true]);
  assert.deepEqual(await rebuild(w), ['ZD_1', 'ZD_2', 'ZD_4']);
});

test('되돌리기: 행 다시, untrash, 계산 요청 / 같은 날 새 제출이 있으면 conflict', async (t) => {
  const w = await rig(t);
  const p = await preview(w);
  await w.full().execute(admin, p.id, TG);
  await w.pg.query(`select compute_rebuild_done($1, $2, array['ZD_1','ZD_2','ZD_4'])`, [w.city, D]); // 그 사이 계산이 돌았다고 치고
  await w.finishRuns();
  const u = await w.full().preview(admin, 'change_undo', { change_id: p.id }, 1001, TG);
  assert.match(u.text, /되돌리기/);
  assert.match(u.text, /되돌리기: 안 됨/);
  const out = await w.full().execute(admin, u.id, TG);
  assert.match(out, /되돌렸습니다/, out);
  assert.equal(await subs(w), 1);
  assert.deepEqual(await q(w, `select count(*)::int as n from upload_city where name = $1`, [w.who]), [{ n: 1 }]);
  assert.deepEqual(await q(w, `select link_idx from counted_links where name = $1 order by link_idx`, [w.who]), [{ link_idx: 3 }, { link_idx: 4 }, { link_idx: 5 }, { link_idx: 6 }]);
  assert.deepEqual(await trashed(w), [false, false, false]);
  // 되돌린 뒤에도 같은 규칙으로 다시 쌓는다(ZD_4의 계산 현장 완료는 지울 때 이미 꺼서 이제 대상 아님 — 다시 계산이 다시 켠다)
  assert.deepEqual(await rebuild(w), ['ZD_1', 'ZD_2']);
  assert.equal(w.dispatches.length, 2);
  assert.equal(w.dispatches[1].client_payload.day, D);
  assert.deepEqual(await q(w, `select status from bot_changes where id = $1`, [p.id]), [{ status: 'undone' }]);

  // 다시 지우고, 같은 날 같은 이름이 새로 올라오면 되돌리기 거절(미리보기·실행 둘 다)
  await w.finishRuns();
  const p2 = await preview(w);
  await w.full().execute(admin, p2.id, TG);
  await w.finishRuns();
  const u2 = await w.full().preview(admin, 'change_undo', { change_id: p2.id }, 1001, TG);
  await w.pg.query(`insert into submissions (day, name, state) values ($1, $2, '완료')`, [D, w.who]);
  // 12-19 최종 리뷰 M3: 조사DB 글(공통 conflict 글은 iWizard 이야기라 맞지 않음) — 미리보기·실행(SQL conflict) 둘 다
  await assert.rejects(w.full().preview(admin, 'change_undo', { change_id: p2.id }, 1001, TG), (e: unknown) => e instanceof HttpError && e.code === 'submission_exists');
  const out2 = await w.full().execute(admin, u2.id, TG);
  assert.match(out2, /^실패: 같은 날 같은 이름 제출이 새로 있습니다/);
  assert.ok(!/iWizard/.test(out2), out2);
  assert.deepEqual(await trashed(w), [true, true, true], '되살렸던 Drive는 다시 휴지통');
  assert.equal(w.dispatches.length, 3);
});

test('이름 바꾸기 진행 중이면 잠금으로 막힘(409)', async (t) => {
  const w = await rig(t);
  const p = await preview(w);
  await w.pg.query(`select app_upload_rename_begin('배준호', $1, $2, 'A')`, [D, w.who]); // 이름 바꾸기가 잠금을 잡음
  const out = await w.full().execute(admin, p.id, TG);
  assert.match(out, /^실패: .*바뀐 것 없음/);
  assert.match(out, /이름 바꾸기·삭제/); // 12-19 최종 리뷰 M3: 조사DB 글
  assert.ok(!/iWizard/.test(out), out);
  assert.deepEqual(await trashed(w), [false, false, false]);
  assert.equal(await subs(w), 1);
  // 거꾸로: 삭제가 잠금을 잡은 동안 이름 바꾸기도 막힘
  await w.pg.query(`delete from upload_rename_locks`);
  await w.db.rpc('bot_submission_begin', { p_actor: '배준호', p_day: D, p_name: w.who });
  await assert.rejects(w.db.rpc('app_upload_rename_begin', { p_actor: '배준호', p_day: D, p_old: w.who, p_new: 'A' }), (e: unknown) => e instanceof HttpError && e.code === 'conflict');
  await w.db.rpc('bot_submission_end', { p_day: D, p_name: w.who });
  assert.equal(await locks(w), 0);
});

test('148차 자동 완료(완료일 = 앞 날)·계산이 켠 현장 완료도 지운다 — 다시 계산 뒤 진행중·완료일 없음', async (t) => {
  const w = await rig(t);
  // who가 D에 새 바운더리를 열어 하던 ZD_5가 D에 자동 완료: done_auto_day = D, 완료일 = 마지막으로 조사한 날(PREV),
  // 현장 완료는 트리거가 완료일(PREV) 정오로 씀 — 계산이 쓴 값 그대로
  await w.pg.query(`insert into boundaries (city_id, bid, polygon, length_m, status_auto, status_auto_at, done_m, done_m_at,
                      start_auto, start_auto_at, start_flag, done_auto_day, end_auto, end_auto_at, end_flag, field_done, field_done_by, field_done_at)
                    values ($1, 'ZD_5', $2::jsonb, 1000, '완료', now(), 1000, now(), $3, now(), '자동', $4, $3, now(), '자동',
                            true, '자동', ($3::date + time '12:00') at time zone 'Asia/Riyadh')`, [w.city, POLY, PREV, D]);
  await w.pg.query(`insert into counted_links (city_id, kind, link_idx, bid, first_day, name, reason)
                    values ($1, 'alley', 7, 'ZD_5', $2, $3, 'rst'), ($1, 'alley', 8, 'ZD_5', $4, $3, 'done')`, [w.city, PREV, w.who, D]);
  await w.full().execute(admin, (await preview(w)).id, TG);
  const after = await q<Record<string, unknown>>(w, `select status_auto, done_auto_day, end_auto, end_flag, start_auto::text, field_done, field_done_by
                                                     from boundaries where city_id = $1 and bid = 'ZD_5'`, [w.city]);
  assert.deepEqual(after, [{ status_auto: '진행예정', done_auto_day: null, end_auto: null, end_flag: null, start_auto: PREV, field_done: false, field_done_by: null }]);
  assert.ok((await rebuild(w)).includes('ZD_5'));
  // 러너의 D 계산: 엔진 force가 앞 날 링크(7)로 진행중 줄을 낸다 → 진행중, 완료일 없음
  await w.record(D, [w.row('ZD_5', '진행중', 100, PREV)], []);
  const [b] = await q<Record<string, unknown>>(w, `select status_auto, end_auto, public.eff_end(b)::text as eff_end, public.date_status(b) as date_status, field_done
                                                   from boundaries b where city_id = $1 and bid = 'ZD_5'`, [w.city]);
  assert.deepEqual(b, { status_auto: '진행중', end_auto: null, eff_end: null, date_status: '진행중', field_done: false });
});

test('계산이 대기·도는 중이면 미리보기·실행·되돌리기 모두 거절, 아무것도 안 바뀜', async (t) => {
  const w = await rig(t);
  const p = await preview(w); // 계산 없을 때 만든 미리보기
  await w.pg.query(`select compute_run_start($1, 'manual', null)`, [TODAY]); // 대기 중인 계산(다른 날이어도)
  await assert.rejects(preview(w), (e: unknown) => e instanceof HttpError && e.code === 'compute_running');
  const out = await w.full().execute(admin, p.id, TG);
  assert.equal(out, '실패: 계산 중입니다 — 끝난 뒤 다시 해 주세요 · 바뀐 것 없음');
  assert.equal(await subs(w), 1);
  assert.deepEqual(await trashed(w), [false, false, false]);
  assert.equal((await bnd(w, 'ZD_1')).status_auto, '완료');
  assert.deepEqual(await rebuild(w), []);
  assert.equal(await locks(w), 0);
  assert.equal(w.dispatches.length, 0);
  // 되돌리기: 지운 뒤 그 계산(삭제가 요청한 것)이 아직 돌면 미리보기·SQL 모두 막힘
  await w.finishRuns();
  const p2 = await preview(w);
  await w.full().execute(admin, p2.id, TG);
  await assert.rejects(w.full().preview(admin, 'change_undo', { change_id: p2.id }, 1001, TG), (e: unknown) => e instanceof HttpError && e.code === 'compute_running');
  await assert.rejects(w.db.rpc('bot_submission_restore', { p_change: p2.id, p_actor: '배준호' }), (e: unknown) => e instanceof HttpError && e.code === 'compute_running');
  assert.equal(await subs(w), 0);
  // 3시간 넘게 멈춘 run은 죽은 러너로 보고 막지 않는다
  await w.pg.query(`update compute_runs set requested_at = now() - interval '4 hours' where status in ('queued', 'running')`);
  await w.full().preview(admin, 'change_undo', { change_id: p2.id }, 1001, TG);
});
