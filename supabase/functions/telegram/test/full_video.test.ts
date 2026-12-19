// 12-20 비서 묶음 작업 video_delete(영상조사DB 삭제) — 진짜 PGlite(마이그레이션 그대로) + FakeDrive.
// 지우는 것: video_uploads 한 줄 + Drive 영상조사DB 폴더 + ETC 복사본({날}_{label}_영상_etc.db). 병합이 끝난 날만 ETC 병합을 다시 요청.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from '../../upload-session/test/pg.ts';
import { env as baseEnv } from '../../upload-session/test/helpers.ts';
import { makeDb } from '../../upload-session/db.ts';
import { makeDriveStorage, type Storage } from '../../upload-session/drive.ts';
import { resetTokenCache, type FetchFn } from '../../upload-session/google_token.ts';
import { HttpError } from '../../upload-session/errors.ts';
import { etcDir, videoDbDir, videoEtcName } from '../../upload-session/paths.ts';
import { FakeDrive } from '../../upload-session/test/fake_drive.ts';
import type { Env } from '../../upload-session/auth.ts';
import type { BotUser } from '../handler.ts';
import { makeFull } from '../full/confirm.ts';
import { VIDEO_DELETE_TOOL, videoKind } from '../full/video.ts';
import { errText } from '../tools.ts';

const TODAY = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const ago = (n: number) => new Date(Date.parse(TODAY) - n * 86400_000).toISOString().slice(0, 10);
const D = ago(30); // 7일 제한 없음 — 한 달 전 날로 시험
const ymd = (d: string) => d.replaceAll('-', '');
const ENV: Env = { ...baseEnv(), GITHUB_REPO: 'owner/repo', GITHUB_TOKEN: 'ghp_x' };
const TG = '1001';
const admin: BotUser = { name: '배준호', is_admin: true, can_command: true, full_control: true };

type W = Awaited<ReturnType<typeof rig>>;

async function rig(t: TestContext, who = '이광수') {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const merges: { event_type: string; client_payload: { day: string } }[] = [];
  const lose = new Set<string>(); // DB에서 끝난 뒤 응답만 잃는다
  const drop = new Set<string>(); // DB에 닿기 전에 끊긴다(500)
  const fail = new Set<string>(); // 확정 오류(conflict)
  let ghDown = false;
  const fetchFn: FetchFn = async (url, init) => {
    if (String(url).startsWith('https://api.github.com/')) {
      if (ghDown) return new Response(null, { status: 500 });
      merges.push(JSON.parse(String(init?.body)));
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
  await pg.query(`insert into users (name, pin_entry, is_admin, is_surveyor) values ('배준호', 'x', true, false), ('A', 'x', false, true)`);
  await pg.query(`insert into bot_users (name, tg_id, enabled, can_command) values ('배준호', $1, true, true)`, [TG]);
  await pg.query(`insert into bot_full_control (tg_id, name) values ($1, '배준호') on conflict do nothing`, [TG]);
  await pg.query(`insert into video_uploads (day, name) values ($1, $2), ($1, 'A')`, [D, who]);
  const dd = ymd(D);
  await storage.putSmall(await storage.ensurePath(videoDbDir(dd, who)), 'link.txt', 'abc');
  await storage.putSmall(await storage.ensurePath([...videoDbDir(dd, who), 'DB']), 'etc.db', 'etcdb');
  await storage.putSmall(await storage.ensurePath(etcDir(dd)), videoEtcName(dd, who), 'etcdb');
  await storage.putSmall(await storage.ensurePath(videoDbDir(dd, 'A')), 'link.txt', 'a'); // 다른 사람 것 — 그대로여야
  await storage.putSmall(await storage.ensurePath(etcDir(dd)), videoEtcName(dd, 'A'), 'a');
  await storage.putSmall(await storage.ensurePath(etcDir(dd)), `${dd}_${who}_etc.db`, 'ordinary'); // 일반 조사DB의 ETC — 건드리지 않음
  const deps = (s: Storage = storage) => ({ db, storage: s, env: ENV, fetchFn, log: () => {} });
  const full = (s: Storage = storage) => makeFull(db, { video_delete: { def: VIDEO_DELETE_TOOL, change: videoKind(deps(s)) } }, () => {});
  const setEtc = (status: string) => pg.query(`insert into etc_merges (day, status) values ($1, $2) on conflict (day) do update set status = $2`, [D, status]);
  return { pg, db, drive, storage, merges, lose, drop, fail, who, full, setEtc, setGhDown: (v: boolean) => { ghDown = v; } };
}

const q = async <T>(w: W, sql: string, p: unknown[] = []) => (await w.pg.query(sql, p)) as T[];
const rows = async (w: W, name = w.who) => (await q<{ n: number }>(w, `select count(*)::int as n from video_uploads where day = $1 and name = $2`, [D, name]))[0].n;
const etcStatus = async (w: W) => (await q<{ status: string }>(w, `select status from etc_merges where day = $1`, [D]))[0]?.status ?? null;
const preview = (w: W, s?: Storage, input: Record<string, unknown> = { day: D, label: w.who }) => w.full(s).preview(admin, 'video_delete', input, 1001, TG);
const deletes = (w: W) => w.drive.calls.filter((c) => c.method === 'DELETE').length;
// 그 사람 영상조사DB 폴더·ETC 복사본의 id (휴지통 여부와 상관없이) — 일반 ETC({날}_{이름}_etc.db)·다른 사람 것은 안 들어간다
function mine(w: W): string[] {
  const dd = ymd(D);
  return [...w.drive.files.values()].filter((f) => f.name === `${dd}_${w.who}(조사DB)` || f.name === videoEtcName(dd, w.who)).map((f) => f.id);
}
const trashed = (w: W) => mine(w).map((id) => w.drive.files.get(id)!.trashed);
const trashedByName = (w: W, name: string) => [...w.drive.files.values()].find((f) => f.name === name)!.trashed;

test('미리보기: 기록·Drive 폴더(파일 수·크기)·ETC 복사본·병합 안 함 문구, 아무것도 안 바뀜', async (t) => {
  const w = await rig(t);
  const p = await preview(w);
  assert.match(p.text, /영상조사DB 삭제/);
  assert.match(p.text, /영상 완료 기록 1줄/);
  assert.match(p.text, new RegExp(`영상조사DB/${ymd(D)}/${ymd(D)}_이광수\\(조사DB\\) \\(파일 2개·`));
  assert.match(p.text, new RegExp(`ETC/${ymd(D)}_ETC/${ymd(D)}_이광수_영상_etc\\.db`));
  assert.match(p.text, /ETC 병합 다시 요청: 안 함/);
  assert.match(p.text, /되돌리기: 됨/);
  assert.ok(!/iWizard/.test(p.text), 'iWizard 요청이 없으면 경고 줄도 없음');
  assert.equal(await rows(w), 1);
  assert.deepEqual(trashed(w), [false, false]);
  assert.equal(w.merges.length, 0);
  assert.deepEqual(await q(w, `select 1 from bot_change_rows`), []);
});

test('실행(병합 완료 날): 줄 삭제, Drive 2곳 휴지통, ETC 병합 재요청 1번', async (t) => {
  const w = await rig(t);
  await w.setEtc('완료');
  const p = await preview(w);
  assert.match(p.text, /ETC 병합 다시 요청: 함/);
  const out = await w.full().execute(admin, p.id, TG);
  assert.match(out, /영상조사DB를 지웠습니다 — .* 이광수/, out);
  assert.match(out, /ETC 병합을 다시 요청했습니다/);
  assert.equal(await rows(w), 0);
  assert.equal(await rows(w, 'A'), 1, '다른 사람 줄은 그대로');
  assert.deepEqual(trashed(w), [true, true]);
  assert.equal(trashedByName(w, `${ymd(D)}_A(조사DB)`), false);
  assert.equal(trashedByName(w, videoEtcName(ymd(D), 'A')), false);
  assert.equal(trashedByName(w, `${ymd(D)}_이광수_etc.db`), false, '일반 ETC는 그대로');
  assert.equal(deletes(w), 0, '영구 삭제 없음');
  assert.equal(w.merges.length, 1);
  assert.equal(w.merges[0].event_type, 'etc_merge');
  assert.equal(w.merges[0].client_payload.day, D);
  assert.equal(await etcStatus(w), '대기');
  assert.deepEqual(await q(w, `select tbl, op from bot_change_rows where change_id = $1`, [p.id]), [{ tbl: 'video_uploads', op: 'delete' }]);
});

test('실행(병합 대기·없음·행 없음) → 재요청 0번', async (t) => {
  for (const st of ['대기', '없음', '실패', null]) {
    const w = await rig(t);
    if (st) await w.setEtc(st);
    const out = await w.full().execute(admin, (await preview(w)).id, TG);
    assert.match(out, /영상조사DB를 지웠습니다/, `${st}: ${out}`);
    assert.match(out, /그대로 둡니다/);
    assert.ok(!/다시 요청했습니다/.test(out), out);
    assert.equal(w.merges.length, 0, String(st));
    assert.equal(await etcStatus(w), st, '병합 상태는 그대로');
    assert.deepEqual(trashed(w), [true, true]);
  }
});

test("병합 중 → 미리보기 거절, 미리보기 뒤 '병합 중'이 되면 실행도 거절(Drive 안 건드림)", async (t) => {
  const w = await rig(t);
  await w.setEtc('병합 중');
  await assert.rejects(preview(w), (e: unknown) => e instanceof HttpError && e.code === 'etc_merging');
  assert.match(errText(new HttpError(409, 'etc_merging')), /ETC 병합 중입니다 — 끝난 뒤 다시 해 주세요/);
  await w.setEtc('완료');
  const p = await preview(w);
  await w.setEtc('병합 중');
  const out = await w.full().execute(admin, p.id, TG);
  assert.match(out, /^실패: ETC 병합 중입니다/);
  assert.match(out, /바뀐 것 없음/);
  assert.equal(await rows(w), 1);
  assert.deepEqual(trashed(w), [false, false]);
  assert.equal(w.merges.length, 0);
});

test("Drive 휴지통 뒤 SQL 직전에 '병합 중'이 되면 SQL이 거절 → Drive 되살림", async (t) => {
  const w = await rig(t);
  await w.setEtc('완료');
  const p = await preview(w);
  let n = 0;
  const racing = { ...w.storage, trash: async (id: string) => { await w.storage.trash(id); if (++n === 2) await w.setEtc('병합 중'); } } as Storage;
  const out = await w.full(racing).execute(admin, p.id, TG);
  assert.match(out, /^실패: ETC 병합 중입니다.*바뀐 것 없음/);
  assert.deepEqual(trashed(w), [false, false]);
  assert.equal(await rows(w), 1);
  assert.equal(w.merges.length, 0);
});

test('Drive 두 번째 trash 실패 → 첫 번째 untrash, SQL 안 함', async (t) => {
  const w = await rig(t);
  await w.setEtc('완료');
  let n = 0;
  const flaky = { ...w.storage, trash: async (id: string) => { if (++n === 2) throw new HttpError(503, 'upstream_busy', 'drive'); return w.storage.trash(id); } } as Storage;
  const p = await preview(w, flaky);
  const out = await w.full(flaky).execute(admin, p.id, TG);
  assert.match(out, /^실패: /);
  assert.match(out, /Drive 2번째 휴지통 보내기 실패/);
  assert.match(out, /되살렸습니다/);
  assert.deepEqual(trashed(w), [false, false]);
  assert.equal(await rows(w), 1);
  assert.equal(w.merges.length, 0);
});

test('되살리기도 실패하면 PartialFailure 글(원인·못 되살린 개수)', async (t) => {
  const w = await rig(t);
  let n = 0;
  const bad = {
    ...w.storage,
    trash: async (id: string) => { if (++n === 2) throw new HttpError(503, 'upstream_busy', 'drive'); return w.storage.trash(id); },
    untrash: async () => { throw new HttpError(503, 'upstream_busy', 'drive'); },
  } as Storage;
  const out = await w.full(bad).execute(admin, (await preview(w, bad)).id, TG);
  assert.match(out, /^실패: .*못 되살린 1개|^실패: .*되살리지 못한 1개/);
  assert.equal(await rows(w), 1);
});

test('SQL 실패 → Drive untrash · 응답만 잃었으면 성공 · 모르면 「확인 필요」(Drive 그대로)', async (t) => {
  const w = await rig(t);
  w.fail.add('bot_video_delete');
  let out = await w.full().execute(admin, (await preview(w)).id, TG);
  assert.match(out, /^실패: .*바뀐 것 없음/);
  assert.deepEqual(trashed(w), [false, false]);
  assert.equal(await rows(w), 1);
  w.fail.clear();

  w.drop.add('bot_video_delete'); // DB에 안 닿음 → 줄이 남아 있음 → 모름
  out = await w.full().execute(admin, (await preview(w)).id, TG);
  assert.match(out, /확인 필요/);
  assert.deepEqual(trashed(w), [true, true], '커밋됐는지 모르면 Drive를 되살리지 않는다');
  assert.equal(await rows(w), 1);
  w.drop.clear();
  for (const id of mine(w)) await w.storage.untrash(id);

  w.lose.add('bot_video_delete'); // DB에선 끝남 → 줄이 사라진 것을 보고 성공
  out = await w.full().execute(admin, (await preview(w)).id, TG);
  assert.match(out, /영상조사DB를 지웠습니다/, out);
  assert.equal(await rows(w), 0);
});

test('ETC 병합 재요청이 실패해도 삭제는 성공 — 글에 /merge 안내', async (t) => {
  const w = await rig(t);
  await w.setEtc('완료');
  w.setGhDown(true);
  const out = await w.full().execute(admin, (await preview(w)).id, TG);
  assert.match(out, /영상조사DB를 지웠습니다/);
  assert.match(out, /ETC 병합은 다시 요청해 주세요\(\/merge\)/);
  assert.equal(await rows(w), 0);
  assert.deepEqual(trashed(w), [true, true]);
});

test('되돌리기: untrash·줄 다시·병합 완료였으면 재요청 / 새 업로드가 있으면 거절', async (t) => {
  const w = await rig(t);
  await w.setEtc('완료');
  const p = await preview(w);
  await w.full().execute(admin, p.id, TG);
  assert.equal(w.merges.length, 1);
  await w.setEtc('완료'); // 그 병합이 끝났다고 치기
  const u = await w.full().preview(admin, 'change_undo', { change_id: p.id }, 1001, TG);
  assert.match(u.text, /되돌리기: 안 됨/);
  const out = await w.full().execute(admin, u.id, TG);
  assert.match(out, /되돌렸습니다/, out);
  assert.equal(await rows(w), 1);
  assert.deepEqual(trashed(w), [false, false]);
  assert.equal(w.merges.length, 2);
  assert.deepEqual(await q(w, `select status from bot_changes where id = $1`, [p.id]), [{ status: 'undone' }]);

  // 다시 지우고, 같은 날 같은 이름이 새로 올라오면 거절 — ① 줄 ② Drive 폴더
  await w.setEtc('대기');
  const p2 = await preview(w);
  await w.full().execute(admin, p2.id, TG);
  const u2 = await w.full().preview(admin, 'change_undo', { change_id: p2.id }, 1001, TG);
  await w.pg.query(`insert into video_uploads (day, name) values ($1, $2)`, [D, w.who]);
  await assert.rejects(w.full().preview(admin, 'change_undo', { change_id: p2.id }, 1001, TG), (e: unknown) => e instanceof HttpError && e.code === 'video_exists');
  const o2 = await w.full().execute(admin, u2.id, TG);
  assert.match(o2, /^실패: 같은 날 같은 이름 영상조사DB가 새로 올라와 있습니다/);
  assert.deepEqual(trashed(w), [true, true], '되살렸던 Drive는 다시 휴지통');
  await assert.rejects(w.db.rpc('bot_video_restore', { p_change: p2.id, p_actor: '배준호' }), (e: unknown) => e instanceof HttpError && e.code === 'conflict'); // SQL도 막음
  await w.pg.query(`delete from video_uploads where day = $1 and name = $2`, [D, w.who]);
  await w.storage.putSmall(await w.storage.ensurePath(videoDbDir(ymd(D), w.who)), 'new.txt', 'n'); // 새 폴더만 있음
  await assert.rejects(w.full().preview(admin, 'change_undo', { change_id: p2.id }, 1001, TG), (e: unknown) => e instanceof HttpError && e.code === 'video_exists');
  assert.equal(await rows(w), 0);
});

test('되돌리기 실행 때 Drive 폴더가 새로 생겨 있으면 거절(미리보기 뒤에 올라온 경우)', async (t) => {
  const w = await rig(t);
  await w.full().execute(admin, (await preview(w)).id, TG);
  const u = await w.full().preview(admin, 'change_undo', { change_id: 1 }, 1001, TG);
  await w.storage.putSmall(await w.storage.ensurePath(videoDbDir(ymd(D), w.who)), 'new.txt', 'n');
  const out = await w.full().execute(admin, u.id, TG);
  assert.match(out, /^실패: 같은 날 같은 이름 영상조사DB가 새로 올라와 있습니다/);
  assert.equal(trashed(w).filter(Boolean).length, 2, '원래 두 곳은 그대로 휴지통(untrash 전에 거절)');
  assert.equal(trashed(w).length, 3);
  assert.equal(await rows(w), 0);
});

test('실행 때 Drive 재확인: 미리보기 뒤 폴더 내용이 바뀌거나 새 ETC가 생기면 stale, 아무것도 안 바뀜', async (t) => {
  const w = await rig(t);
  const p = await preview(w);
  await w.storage.putSmall(await w.storage.ensurePath(videoDbDir(ymd(D), w.who)), 'late.txt', 'late'); // 업로드가 끝나는 중
  const out = await w.full().execute(admin, p.id, TG);
  assert.match(out, /^실패: .*Drive가 바뀌었습니다.*바뀐 것 없음/);
  assert.equal(await rows(w), 1);
  assert.deepEqual(trashed(w), [false, false]);

  const w2 = await rig(t);
  const p2 = await preview(w2);
  const etcFile = [...w2.drive.files.values()].find((f) => f.name === videoEtcName(ymd(D), w2.who))!;
  etcFile.trashed = true; // 미리보기 뒤 사라진 항목도 잡는다
  const out2 = await w2.full().execute(admin, p2.id, TG);
  assert.match(out2, /^실패: .*Drive가 바뀌었습니다/);
  assert.equal(await rows(w2), 1);
});

test("되돌리기: '병합 중'이면 미리보기 거절, SQL 시점에 '병합 중'이 되면 etc_merging 글(Drive 다시 휴지통)", async (t) => {
  const w = await rig(t);
  const p = await preview(w);
  await w.full().execute(admin, p.id, TG);
  await w.setEtc('병합 중');
  await assert.rejects(w.full().preview(admin, 'change_undo', { change_id: p.id }, 1001, TG), (e: unknown) => e instanceof HttpError && e.code === 'etc_merging');
  await w.setEtc('완료');
  const u = await w.full().preview(admin, 'change_undo', { change_id: p.id }, 1001, TG);
  const racing = { ...w.storage, untrash: async (id: string) => { await w.storage.untrash(id); await w.setEtc('병합 중'); } } as Storage;
  const out = await w.full(racing).execute(admin, u.id, TG);
  assert.match(out, /^실패: ETC 병합 중입니다 — 끝난 뒤 다시 해 주세요/);
  assert.ok(!/그새 데이터가 바뀌었습니다/.test(out), out);
  assert.deepEqual(trashed(w), [true, true]);
  assert.equal(await rows(w), 0);
});

test('iWizard 요청에 이 label이 들어 있으면 경고(videos·more 둘 다)', async (t) => {
  const w = await rig(t);
  const [{ id }] = await q<{ id: number }>(w, `insert into iwizard_requests (actor, day, names, videos, status) values ('배준호', $1, '{}', array[$2::text], 'done') returning id::int`, [D, w.who]);
  const [{ id: id2 }] = await q<{ id: number }>(w, `insert into iwizard_requests (actor, day, names, status, more) values ('배준호', $1, array['A'], 'done', $2::jsonb) returning id::int`,
    [ago(1), JSON.stringify([{ day: D, names: [], videos: [w.who] }])]);
  await q(w, `insert into iwizard_requests (actor, day, names, videos, status) values ('배준호', $1, '{}', array[$2::text], 'failed')`, [D, w.who]); // 실패한 요청은 안 셈
  const p = await preview(w);
  assert.match(p.text, new RegExp(`iWizard 요청 #${id}, #${id2}.*되돌릴 수 없음`));
});

test('없는 것·이상한 label·따옴표 label', async (t) => {
  const w = await rig(t);
  await assert.rejects(preview(w, undefined, { day: D, label: '없는사람' }), (e: unknown) => e instanceof HttpError && /영상조사DB가 없습니다/.test(e.detail ?? ''));
  await assert.rejects(preview(w, undefined, { day: '2026/12/01', label: w.who }), (e: unknown) => e instanceof HttpError && /YYYY-MM-DD/.test(e.detail ?? ''));
  for (const label of ['', '이(광수)', 'a/b', '..', 'x'.repeat(41)]) {
    await assert.rejects(preview(w, undefined, { day: D, label }), (e: unknown) => e instanceof HttpError && e.code === 'bad_request', `label=${label}`);
  }
  await assert.rejects(w.db.rpc('bot_video_delete', { p_change: 1, p_actor: 'A', p_day: D, p_label: w.who }), (e: unknown) => e instanceof HttpError && e.code === 'forbidden');

  const q2 = await rig(t, "오'길동");
  const p = await preview(q2);
  assert.match(p.text, /영상 완료 기록 1줄/);
  const out = await q2.full().execute(admin, p.id, TG);
  assert.match(out, /영상조사DB를 지웠습니다/, out);
  assert.equal(await rows(q2), 0);
  assert.deepEqual(trashed(q2), [true, true]);
});

test('줄은 없고 Drive만 남은 경우도 지운다 / 줄만 있고 Drive 없는 경우도', async (t) => {
  const a = await rig(t);
  await a.pg.query(`delete from video_uploads where day = $1 and name = $2`, [D, a.who]);
  const pa = await preview(a);
  assert.match(pa.text, /영상 완료 기록 없음/);
  const oa = await a.full().execute(admin, pa.id, TG);
  assert.match(oa, /영상조사DB를 지웠습니다/, oa);
  assert.deepEqual(trashed(a), [true, true]);

  const b = await rig(t);
  for (const id of mine(b)) await b.storage.trash(id);
  const pb = await preview(b);
  assert.match(pb.text, /Drive 휴지통 0개/);
  const ob = await b.full().execute(admin, pb.id, TG);
  assert.match(ob, /영상조사DB를 지웠습니다/, ob);
  assert.equal(await rows(b), 0);
});
