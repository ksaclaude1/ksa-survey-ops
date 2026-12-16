// 44차 [덮어쓰기]: boundaries_stage → boundaries_overwrite(한 도시·한 종류를 지우고 새 묶음을 넣는 한 트랜잭션) ·
// import_trash_old(옛 Drive 파일 → 휴지통). 실제 PGlite + FakeDrive.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { makeDriveStorage } from '../drive.ts';
import { boundaryDir, mainBoundaryDir, networkDir } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-08T00:00:00Z');
const TOKEN = '11111111-2222-4333-8444-555555555555';
const TOKEN2 = '11111111-2222-4333-8444-666666666666';
const MD5_A = 'a'.repeat(32);
const MD5_B = 'b'.repeat(32);
const MD5_C = 'c'.repeat(32);
const KEEP = ['new.shp', 'new.dbf'];

const polygon = (n = 1): unknown => [[[0, 0], [n, 0], [n, n], [0, 0]]];
const row = (bid: string, n = 1, extra: Record<string, unknown> = {}) => ({ bid, polygon: polygon(n), link_count: n, length_m: n * 10, ...extra });

type Setup = { pg: Pg; drive: FakeDrive; e: Env; api: (body: unknown, who?: 'admin' | 'surveyor') => Promise<Response>; hits: string[]; deferred: Promise<unknown>[] };

async function setup(t: TestContext): Promise<Setup> {
  resetTokenCache();
  const drive = new FakeDrive();
  const hits: string[] = [];
  const pg = await makePg(async (url, init) => {
    if (String(url).startsWith('https://hooks.test/')) {
      hits.push(String(init?.body));
      return new Response('ok');
    }
    return drive.fetch(url, init);
  });
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const deferred: Promise<unknown>[] = [];
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet, { defer: (p) => deferred.push(p), sleep: async () => {} });
  const tokens = { admin: await tokenFor(e, '배준호', eAdmin), surveyor: await tokenFor(e, '조사자', eSurveyor) };
  const api = (body: unknown, who: 'admin' | 'surveyor' = 'admin') =>
    handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${tokens[who]}` }, body: JSON.stringify(body) }));
  await api({ action: 'me' });
  await api({ action: 'me' }, 'surveyor');
  return { pg, drive, e, api, hits, deferred };
}

async function city(s: Setup, name: string): Promise<number> {
  return ((await (await s.api({ action: 'city_create', name })).json()) as { id: number }).id;
}

const count = async (pg: Pg, sql: string, params: unknown[] = []) => ((await pg.query(sql, params)) as { n: number }[])[0].n;

// 도시 A: 골목 B-1(진행 기록 가득)·B-2, 메인 M-1(배정) / 도시 B: 골목 B-1. 센 링크·일일 기록·제출도.
async function seed(s: Setup): Promise<{ a: number; b: number }> {
  const a = await city(s, '가시');
  const b = await city(s, '나시');
  await s.pg.query(
    `insert into boundaries (city_id, bid, polygon, link_count, length_m, kind, assignee, status_auto, manual_done, done_m, start_manual, end_manual, note,
                             status_manual, field_done, video_done, video_note)
     values ($1, 'B-1', $3::jsonb, 3, 50, 'alley', '조사자', '완료', true, 50, '2026-10-01', '2026-10-02', '메모', '완료', true, true, '영상'),
            ($1, 'B-2', $3::jsonb, 1, 10, 'alley', null, '진행중', false, 5, null, null, '', null, false, false, null),
            ($1, 'M-1', $3::jsonb, 2, 20, 'main', '조사자', '진행중', false, 7, '2026-10-03', null, '메인', null, false, false, null),
            ($2, 'B-1', $3::jsonb, 1, 10, 'alley', '조사자', '완료', true, 10, null, null, '', null, false, false, null)`,
    [a, b, JSON.stringify(polygon(1))],
  );
  await s.pg.query(
    `insert into counted_links (city_id, kind, link_idx, bid, first_day, name, reason) values
       ($1, 'alley', 1, 'B-1', '2026-10-01', '조사자', 'rst'), ($1, 'alley', 2, 'B-9', '2026-10-01', '조사자', 'rst'),
       ($1, 'main', 3, 'M-1', '2026-10-01', '조사자', 'rst'), ($2, 'alley', 1, 'B-1', '2026-10-01', '조사자', 'rst')`,
    [a, b],
  );
  await s.pg.query(`insert into daily_done (city_id, day, name, done_m, done_boundaries) values ($1, '2026-10-01', '조사자', 50, 1)`, [a]);
  await s.pg.query(`insert into daily_km (city_id, day, name, km, source) values ($1, '2026-10-01', '조사자', 1.5, '자동')`, [a]);
  await s.pg.query(`insert into submissions (day, name, state, rst_files) values ('2026-10-01', '조사자', '완료', 2)`);
  // 새 파일(이번에 올린 것) — 확정은 keep의 .shp가 Drive에 있어야 한다
  await seedFiles(s, boundaryDir('가시'), [['new-shp', 'new.shp', MD5_B], ['new-dbf', 'new.dbf', MD5_B]]);
  await seedFiles(s, mainBoundaryDir('가시'), [['m-new-shp', 'new.shp', MD5_B]]);
  return { a, b };
}

const snap = (pg: Pg, sql: string, params: unknown[]) => pg.query(sql, params);

test('overwrite_admin_only: 조사자는 쌓기·확정 모두 403, 아무것도 안 바뀜', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  const st = await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 0, rows: [row('B-9')] }, 'surveyor');
  assert.equal(st.status, 403);
  await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 0, rows: [row('B-9')] });
  const ow = await s.api({ action: 'boundaries_overwrite', keep: KEEP, city_id: a, kind: 'alley', token: TOKEN, parts: 1, confirm: '가시' }, 'surveyor');
  assert.equal(ow.status, 403);
  const tr = await s.api({ action: 'import_trash_old', city_id: a, kind: 'alley', token: TOKEN }, 'surveyor');
  assert.equal(tr.status, 403);
  assert.equal(await count(s.pg, `select count(*)::int as n from boundaries where city_id = $1`, [a]), 3);
});

test('overwrite_exact_city_kind: 그 도시·골목만 새 묶음으로, 메인·다른 도시·일일 기록·제출은 그대로, 판 번호 오름', async (t) => {
  const s = await setup(t);
  const { a, b } = await seed(s);
  const others = () => snap(s.pg, `select * from boundaries where (city_id = $1 and kind = 'main') or city_id = $2 order by city_id, bid`, [a, b]);
  const facts = () => snap(s.pg, `select (select json_agg(d) from daily_done d) as dd, (select json_agg(k) from daily_km k) as dk, (select json_agg(x) from submissions x) as sub`, []);
  const before = await others();
  const facts0 = await facts();
  const rev = () => snap(s.pg, 'select rev from poly_revs where city_id = $1', [a]);
  const rev0 = await rev();
  const revB = await snap(s.pg, 'select rev from poly_revs where city_id = $1', [b]);

  // 두 묶음, 둘째 묶음은 [이어서 하기]처럼 한 번 더 보냄(같은 part = 덮어씀)
  const p0 = await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 0, rows: [row('B-1', 5), row('B-7', 2)] });
  assert.deepEqual(await p0.json(), { staged: 2 });
  await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 1, rows: [row('B-8', 3)] });
  await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 1, rows: [row('B-8', 3)] });
  assert.equal(await count(s.pg, `select count(*)::int as n from boundaries where city_id = $1 and kind = 'alley'`, [a]), 2, '쌓기만으로는 안 바뀜');

  const res = await s.api({ action: 'boundaries_overwrite', keep: KEEP, city_id: a, kind: 'alley', token: TOKEN, parts: 2, confirm: '가시' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { deleted: 2, inserted: 3, skipped: 0, counted_links: 2, bids: ['B-1', 'B-2'], replay: false });

  const alley = await snap(s.pg, `select bid, polygon, link_count, length_m, assignee, status_auto, status_manual, manual_done, done_m, start_manual, end_manual,
                                         note, field_done, video_done, video_note from boundaries where city_id = $1 and kind = 'alley' order by bid`, [a]);
  const fresh = { assignee: null, status_auto: '진행예정', status_manual: null, manual_done: false, done_m: 0, start_manual: null, end_manual: null, note: null, field_done: false, video_done: false, video_note: null };
  const noteDefault = ((await snap(s.pg, `select note from boundaries where city_id = $1 and bid = 'B-7'`, [a])) as { note: unknown }[])[0].note;
  assert.deepEqual(alley, [
    { bid: 'B-1', polygon: polygon(5), link_count: 5, length_m: 50, ...fresh, note: noteDefault },
    { bid: 'B-7', polygon: polygon(2), link_count: 2, length_m: 20, ...fresh, note: noteDefault },
    { bid: 'B-8', polygon: polygon(3), link_count: 3, length_m: 30, ...fresh, note: noteDefault },
  ]);
  assert.deepEqual(await others(), before, '메인·다른 도시 행은 한 글자도 안 바뀜');
  assert.deepEqual(await snap(s.pg, `select city_id, kind, link_idx from counted_links order by city_id, kind, link_idx`, []),
    [{ city_id: a, kind: 'main', link_idx: 3 }, { city_id: b, kind: 'alley', link_idx: 1 }]);
  assert.deepEqual(await facts(), facts0, '일일 기록·제출 그대로');
  assert.notEqual(JSON.stringify(await rev()), JSON.stringify(rev0), '판 번호 오름');
  assert.deepEqual(await snap(s.pg, 'select rev from poly_revs where city_id = $1', [b]), revB, '다른 도시 판 그대로');
  assert.equal(await count(s.pg, 'select count(*)::int as n from boundary_overwrite_parts', []), 0, '쌓은 묶음 정리');

  // 응답이 끊겨 같은 token으로 다시 확정 = 처음 결과 그대로, 두 번 안 함
  const again = await s.api({ action: 'boundaries_overwrite', keep: KEEP, city_id: a, kind: 'alley', token: TOKEN, parts: 2, confirm: '가시' });
  assert.deepEqual(await again.json(), { deleted: 2, inserted: 3, skipped: 0, counted_links: 2, bids: ['B-1', 'B-2'], replay: true });
  assert.equal(await count(s.pg, `select count(*)::int as n from boundaries where city_id = $1 and kind = 'alley'`, [a]), 3);
});

test('overwrite_main_kind: 메인도로만 — 골목은 그대로, "덮어쓰기"로도 확인', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  const alley = () => snap(s.pg, `select * from boundaries where city_id = $1 and kind = 'alley' order by bid`, [a]);
  const before = await alley();
  await s.api({ action: 'boundaries_stage', city_id: a, kind: 'main', token: TOKEN, part: 0, rows: [row('M-5', 1, { kind: 'main' })] });
  const res = await s.api({ action: 'boundaries_overwrite', keep: KEEP, city_id: a, kind: 'main', token: TOKEN, parts: 1, confirm: '덮어쓰기' });
  assert.deepEqual(await res.json(), { deleted: 1, inserted: 1, skipped: 0, counted_links: 1, bids: ['M-1'], replay: false });
  assert.deepEqual(await alley(), before);
  assert.deepEqual(await snap(s.pg, `select bid, kind, assignee from boundaries where city_id = $1 and kind = 'main'`, [a]), [{ bid: 'M-5', kind: 'main', assignee: null }]);
});

test('overwrite_guards: 확인 글자·빠진 묶음·종류 어긋남·빈 확인용·없는 도시 — 아무것도 안 바뀜', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  const all = () => snap(s.pg, 'select * from boundaries order by city_id, bid', []);
  const before = await all();
  const probe = await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 0, rows: [] });
  assert.deepEqual(await probe.json(), { staged: 0 });
  const st = (body: Record<string, unknown>) => s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 0, rows: [row('B-9')], ...body });
  assert.equal((await st({ rows: [row('M-9')] })).status, 400, '골목에 M-');
  assert.equal((await st({ kind: 'main', rows: [row('B-9', 1, { kind: 'main' })] })).status, 400, '메인에 M- 없음');
  assert.equal((await st({ kind: 'main' , rows: [row('M-9')] })).status, 400, '행 kind 없음(=alley) ≠ main');
  assert.equal((await st({ token: 'nope' })).status, 400);
  assert.equal((await st({ part: -1 })).status, 400);
  assert.equal((await st({ kind: 'all' })).status, 400);
  assert.equal((await st({ city_id: 999 })).status, 404);
  assert.equal((await st({})).status, 200);
  assert.equal((await st({ kind: 'main', rows: [row('M-9', 1, { kind: 'main' })] })).status, 400, '한 token은 한 종류만');

  const ow = (body: Record<string, unknown>) => s.api({ action: 'boundaries_overwrite', keep: KEEP, city_id: a, kind: 'alley', token: TOKEN, parts: 1, confirm: '가시', ...body });
  assert.equal((await ow({ confirm: '나시' })).status, 400, '다른 도시 이름');
  assert.equal((await ow({ confirm: '' })).status, 400);
  assert.equal((await ow({ confirm: undefined })).status, 400);
  assert.equal((await ow({ parts: 2 })).status, 409, '묶음 하나가 빠짐');
  assert.equal((await ow({ parts: 0 })).status, 400);
  assert.equal((await ow({ token: TOKEN2 })).status, 409, '안 쌓은 token');
  assert.deepEqual(await all(), before);
  assert.equal((await ow({ confirm: '가시'.normalize('NFD') })).status, 200, 'NFD로 친 이름도 같은 이름');
});

test('overwrite_blocked_while_computing: 계산 중이면 409, 그대로', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  await s.pg.query(`insert into compute_runs (day, reason, status) values ('2026-11-07', 'manual', 'running')`);
  await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 0, rows: [row('B-9')] });
  const res = await s.api({ action: 'boundaries_overwrite', keep: KEEP, city_id: a, kind: 'alley', token: TOKEN, parts: 1, confirm: '가시' });
  assert.equal(res.status, 409);
  assert.equal(await count(s.pg, `select count(*)::int as n from boundaries where city_id = $1 and bid = 'B-1'`, [a]), 1);
});

// ---- Drive 휴지통(확정에 묶임 — 리뷰 I1) ----
async function seedFiles(s: Setup, dir: string[], files: [string, string, string][]): Promise<void> {
  const storage = makeDriveStorage(s.e, s.drive.fetch, quiet);
  const folder = await storage.ensurePath(dir);
  for (const [id, name, md5] of files) s.drive.seedFile(id, name, folder, md5 ? { md5, size: 10 } : { size: 10 });
}
const trashedIds = (d: FakeDrive) => [...d.files.values()].filter((f) => f.trashed).map((f) => f.id).sort();

async function overwrite(s: Setup, a: number, token: string, keep: string[], kind = 'alley', bid = 'B-9') {
  await s.api({ action: 'boundaries_stage', city_id: a, kind, token, part: 0, rows: [row(bid, 1, kind === 'main' ? { kind: 'main' } : {})] });
  return s.api({ action: 'boundaries_overwrite', city_id: a, kind, token, parts: 1, confirm: '가시', keep });
}
const trash = async (s: Setup, body: Record<string, unknown>) => {
  const res = await s.api({ action: 'import_trash_old', ...body });
  return { status: res.status, body: (await res.json()) as unknown };
};

test('trash_old_boundary: 확정 때 잰 옛 SHP 묶음·옛 txt만 휴지통(영구 삭제 아님), 새 파일·메인도로·다른 확장자는 그대로', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  await seedFiles(s, boundaryDir('가시'), [['old-shp', 'old.shp', MD5_A], ['old-dbf', 'OLD.dbf', MD5_A], ['readme', 'readme.pdf', MD5_A]]);
  await seedFiles(s, [...boundaryDir('가시'), 'txt'], [['t-old', 'B-1.txt', MD5_A], ['t-new', 'B-7.txt', MD5_B]]);
  assert.equal((await overwrite(s, a, TOKEN, ['NEW.shp', 'new.dbf', 'B-7.txt'])).status, 200);
  const deletes = () => s.drive.calls.filter((c) => c.method === 'DELETE').length;
  const d0 = deletes();
  assert.deepEqual(await trash(s, { city_id: a, kind: 'alley', token: TOKEN }), { status: 200, body: { trashed: 3, failed: 0 } });
  assert.deepEqual(trashedIds(s.drive), ['old-dbf', 'old-shp', 't-old']);
  assert.equal(deletes(), d0, 'files.delete는 안 부름');
  assert.ok(s.drive.files.has('old-shp'), '휴지통 = 그대로 남아 있음');
  assert.deepEqual(await trash(s, { city_id: a, kind: 'alley', token: TOKEN }), { status: 200, body: { trashed: 0, failed: 0 } }, '다시 시도 = 남은 것만');
});

test('trash_old_requires_confirmed_token: token 없음·확정 안 한 token·다른 종류 token은 400, 이동 0', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  await seedFiles(s, boundaryDir('가시'), [['old-shp', 'old.shp', MD5_A]]);
  assert.equal((await trash(s, { city_id: a, kind: 'alley' })).status, 400);
  assert.equal((await trash(s, { city_id: a, kind: 'alley', token: TOKEN })).status, 400, '확정 전');
  await overwrite(s, a, TOKEN, ['new.shp']);
  assert.equal((await trash(s, { city_id: a, kind: 'main', token: TOKEN })).status, 400, '다른 종류');
  assert.equal((await trash(s, { city_id: a, kind: 'network', token: TOKEN })).status, 400);
  assert.deepEqual(trashedIds(s.drive), []);
});

test('trash_old_superseded: 두 관리자가 겹쳐 덮어쓰면 늦은(낡은) token은 409 superseded — 최신 덮어쓰기의 새 파일은 안 옮김', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  // A는 new.*(seed)를, B는 b.*를 올렸다. 둘 다 올린 뒤 A 확정 → B 확정 → A가 휴지통(낡음) → B가 휴지통.
  await seedFiles(s, boundaryDir('가시'), [['b-shp', 'b.shp', MD5_C], ['b-dbf', 'b.dbf', MD5_C], ['old-shp', 'old.shp', MD5_A]]);
  assert.equal((await overwrite(s, a, TOKEN, ['new.shp', 'new.dbf'], 'alley', 'B-8')).status, 200);
  assert.equal((await overwrite(s, a, TOKEN2, ['b.shp', 'b.dbf'], 'alley', 'B-9')).status, 200);
  const stale = await trash(s, { city_id: a, kind: 'alley', token: TOKEN });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.body, { error: 'superseded' });
  assert.deepEqual(trashedIds(s.drive), [], 'B의 새 b.*는 그대로');
  assert.deepEqual(await trash(s, { city_id: a, kind: 'alley', token: TOKEN2 }), { status: 200, body: { trashed: 3, failed: 0 } });
  assert.deepEqual(trashedIds(s.drive), ['new-dbf', 'new-shp', 'old-shp'], '최신(B) 기준 옛 파일 = A의 new.*·old.*');
  assert.deepEqual(await snap(s.pg, `select bid from boundaries where city_id = $1 and kind = 'alley'`, [a]), [{ bid: 'B-9' }]);
  // 다른 종류(메인)의 덮어쓰기는 골목 token을 낡게 만들지 않는다
  const m = await overwrite(s, a, '11111111-2222-4333-8444-777777777777', ['new.shp'], 'main', 'M-9');
  assert.equal(m.status, 200);
  assert.equal((await trash(s, { city_id: a, kind: 'alley', token: TOKEN2 })).status, 200);
});

test('overwrite_needs_new_files: keep의 .shp가 Drive에 다 안 올라갔으면 확정 전에 409, DB 그대로', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  await seedFiles(s, boundaryDir('가시'), [['ph', 'up.shp', '']]);
  for (const keep of [['up.shp'], ['missing.shp'], ['new.dbf']]) {
    assert.equal((await overwrite(s, a, TOKEN, keep)).status, 409, JSON.stringify(keep));
  }
  for (const keep of [[], ['../x.shp'], 'new.shp', undefined]) {
    assert.equal((await overwrite(s, a, TOKEN, keep as string[])).status, 400, JSON.stringify(keep));
  }
  assert.equal(await count(s.pg, `select count(*)::int as n from boundaries where city_id = $1 and bid = 'B-1'`, [a]), 1);
});

test('trash_old_link: 링크 확정(link_overwrite) 때 잰 옛 묶음·옛 경량 파일만, 새 원본 쌍의 경량 파일과 KSA 폴더는 그대로; 낡은 token 409', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  await seedFiles(s, networkDir('가시'), [
    ['l-old-shp', 'link_old.shp', MD5_A], ['l-old-dbf', 'link_old.dbf', MD5_A],
    ['l-new-shp', 'link.shp', MD5_B], ['l-new-dbf', 'link.dbf', MD5_C],
    ['k-old', `links-v1-${MD5_A}-${MD5_A}.ksl`, MD5_A], ['k-new', `links-v1-${MD5_B}-${MD5_C}.ksl`, MD5_A],
  ]);
  await seedFiles(s, [...networkDir('가시'), 'KSA'], [['ksa', '_link.dat', MD5_A]]);
  assert.equal((await trash(s, { city_id: a, kind: 'link', token: TOKEN })).status, 400, '링크 확정 없이는 안 옮김');
  assert.equal((await s.api({ action: 'link_overwrite', city_id: a, token: TOKEN, keep: ['link.shp', 'link.dbf'] }, 'surveyor')).status, 403);
  assert.equal((await s.api({ action: 'link_overwrite', city_id: a, token: TOKEN, keep: ['nope.shp'] })).status, 409, '새 링크가 Drive에 없음');
  const ok = await s.api({ action: 'link_overwrite', city_id: a, token: TOKEN, keep: ['link.shp', 'link.dbf'] });
  assert.deepEqual(await ok.json(), { old: 3, replay: false, link_stale: 0 });
  // 그 뒤 다른 관리자가 또 링크를 덮어쓰면 앞 token은 낡음
  const later = await s.api({ action: 'link_overwrite', city_id: a, token: TOKEN2, keep: ['link.shp', 'link.dbf'] });
  assert.equal(later.status, 200);
  assert.equal((await trash(s, { city_id: a, kind: 'link', token: TOKEN })).status, 409);
  assert.deepEqual(trashedIds(s.drive), []);
  assert.deepEqual(await trash(s, { city_id: a, kind: 'link', token: TOKEN2 }), { status: 200, body: { trashed: 3, failed: 0 } });
  assert.deepEqual(trashedIds(s.drive), ['k-old', 'l-old-dbf', 'l-old-shp']);
  const files = await (await s.api({ action: 'link_files', city_id: a })).json() as { files: { name: string }[]; compact: { name: string } | null };
  assert.deepEqual(files.files.map((f) => f.name).sort(), ['link.dbf', 'link.shp'], '지도가 새 링크만 본다');
  assert.equal(files.compact?.name, `links-v1-${MD5_B}-${MD5_C}.ksl`);
});

test('trash_old_failure_counted: 휴지통 실패는 failed로(던지지 않음), DB는 이미 바뀐 그대로, 같은 token으로 다시 시도', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  await seedFiles(s, boundaryDir('가시'), [['old-shp', 'old.shp', MD5_A]]);
  await overwrite(s, a, TOKEN, ['new.shp', 'new.dbf']);
  s.drive.failTrash = true;
  assert.deepEqual(await trash(s, { city_id: a, kind: 'alley', token: TOKEN }), { status: 200, body: { trashed: 0, failed: 1 } });
  assert.deepEqual(await snap(s.pg, `select bid from boundaries where city_id = $1 and kind = 'alley'`, [a]), [{ bid: 'B-9' }]);
  s.drive.failTrash = false;
  assert.deepEqual(await trash(s, { city_id: a, kind: 'alley', token: TOKEN }), { status: 200, body: { trashed: 1, failed: 0 } });
  assert.deepEqual(trashedIds(s.drive), ['old-shp']);
});

test('overwrite_webhook: boundaries.changed 한 번 — 새 행 전부 + 새 묶음에 없는 옛 bid, replay는 안 보냄', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  await s.api({ action: 'api_webhook_create', label: 'a', url: 'https://hooks.test/x', events: ['boundaries.changed'] });
  await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 0, rows: [row('B-1', 5), row('B-7', 2)] });
  const body = { action: 'boundaries_overwrite', city_id: a, kind: 'alley', token: TOKEN, parts: 1, confirm: '가시', keep: KEEP };
  assert.equal((await s.api(body)).status, 200);
  assert.equal((await s.api(body)).status, 200); // replay
  await Promise.all(s.deferred);
  const bodies = s.hits.map((h) => JSON.parse(h) as { event: string; action: string; deleted: string[]; boundaries: { bid: string }[] });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].event, 'boundaries.changed');
  assert.equal(bodies[0].action, 'boundaries_overwrite');
  assert.deepEqual(bodies[0].deleted, ['B-2']);
  assert.deepEqual(bodies[0].boundaries.map((b) => b.bid).sort(), ['B-1', 'B-7']);
});

test('overwrite_large_city: 1,500행(8묶음) 한 번 확정 — 시간을 잰다(리뷰 m8)', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  const rows = Array.from({ length: 1500 }, (_, i) => ({ bid: `L-${i}`, polygon: [[[0, 0], [0.001 * (i % 50), 0], [0.001, 0.001 * (1 + (i % 7))], [0, 0]]], link_count: 1, length_m: 10 }));
  for (let p = 0; p < 8; p++) {
    const r = await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: p, rows: rows.slice(p * 188, (p + 1) * 188) });
    assert.equal(r.status, 200);
  }
  const t0 = performance.now();
  const res = await s.api({ action: 'boundaries_overwrite', city_id: a, kind: 'alley', token: TOKEN, parts: 8, confirm: '가시', keep: KEEP });
  const ms = Math.round(performance.now() - t0);
  console.log(`     1,500행 확정 ${ms} ms(PGlite)`);
  assert.equal(((await res.json()) as { inserted: number }).inserted, 1500);
});

test('overwrite_replay_before_drive_check: 확정한 token을 다시 보내면 새 파일이 그새 치워졌어도 첫 결과(409 아님, 웹훅 없음)', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  const first = await overwrite(s, a, TOKEN, ['new.shp', 'new.dbf']);
  const body = (await first.json()) as Record<string, unknown>;
  s.drive.files.get('new-shp')!.trashed = true; // 그 뒤 다른 덮어쓰기가 치움
  const again = await s.api({ action: 'boundaries_overwrite', city_id: a, kind: 'alley', token: TOKEN, parts: 1, confirm: '가시', keep: ['new.shp', 'new.dbf'] });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ...body, replay: true });
  // 확정 안 한 token은 그대로 409(새 파일 없음)
  await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN2, part: 0, rows: [row('B-5')] });
  const fresh = await s.api({ action: 'boundaries_overwrite', city_id: a, kind: 'alley', token: TOKEN2, parts: 1, confirm: '가시', keep: ['new.shp'] });
  assert.equal(fresh.status, 409);
});

// 51차: 덮어쓰기도 쌓은 행의 rk4_length_m을 그대로(없으면 null).
test('overwrite_keeps_rk4_length_m', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 0, rows: [row('B-7', 1, { rk4_length_m: 4.5 }), row('B-8')] });
  assert.equal((await s.api({ action: 'boundaries_overwrite', keep: KEEP, city_id: a, kind: 'alley', token: TOKEN, parts: 1, confirm: '가시' })).status, 200);
  assert.deepEqual(await snap(s.pg, `select bid, rk4_length_m from boundaries where city_id = $1 and kind = 'alley' order by bid`, [a]),
    [{ bid: 'B-7', rk4_length_m: 4.5 }, { bid: 'B-8', rk4_length_m: null }]);
  const bad = await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN2, part: 0, rows: [row('B-9', 1, { rk4_length_m: -1 })] });
  assert.equal(bad.status, 400);
});

// 56차: 덮어쓰기도 쌓은 행의 alley_length_m·length_src를 그대로(없으면 null), 나쁜 값은 쌓을 때 400.
test('overwrite_keeps_attr_length_and_src', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN, part: 0, rows: [row('B-7', 1, { rk4_length_m: 4, alley_length_m: 6, length_src: 'attr' }), row('B-8')] });
  assert.equal((await s.api({ action: 'boundaries_overwrite', keep: KEEP, city_id: a, kind: 'alley', token: TOKEN, parts: 1, confirm: '가시' })).status, 200);
  assert.deepEqual(await snap(s.pg, `select bid, alley_length_m, length_src from boundaries where city_id = $1 and kind = 'alley' order by bid`, [a]),
    [{ bid: 'B-7', alley_length_m: 6, length_src: 'attr' }, { bid: 'B-8', alley_length_m: null, length_src: null }]);
  for (const bad of [{ alley_length_m: -1 }, { length_src: 'match' }]) {
    assert.equal((await s.api({ action: 'boundaries_stage', city_id: a, kind: 'alley', token: TOKEN2, part: 0, rows: [row('B-9', 1, bad)] })).status, 400);
  }
});

// 63차: 메인 링크 묶음(폴리곤 없음 · link_idx)도 쌓기·덮어쓰기로 — 목록·범위가 그대로 들어간다.
test('overwrite_main_link_groups', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  const lrow = (bid: string, links: number[]) => ({ bid, kind: 'main', polygon: [], link_idx: links, link_box: [46, 24, 46.1, 24.1], link_count: links.length, length_m: links.length * 100, rk4_length_m: 0, length_src: 'links' });
  assert.equal((await s.api({ action: 'boundaries_stage', city_id: a, kind: 'main', token: TOKEN, part: 0, rows: [lrow('M-R1', [4, 2]), lrow('M-R2', [9])] })).status, 200);
  assert.equal((await s.api({ action: 'boundaries_overwrite', keep: KEEP, city_id: a, kind: 'main', token: TOKEN, parts: 1, confirm: '가시' })).status, 200);
  assert.deepEqual(await snap(s.pg, `select bid, polygon, link_idx, link_box, length_src from boundaries where city_id = $1 and kind = 'main' order by bid`, [a]), [
    { bid: 'M-R1', polygon: [], link_idx: [2, 4], link_box: [46, 24, 46.1, 24.1], length_src: 'links' },
    { bid: 'M-R2', polygon: [], link_idx: [9], link_box: [46, 24, 46.1, 24.1], length_src: 'links' }]);
  assert.equal((await s.api({ action: 'boundaries_stage', city_id: a, kind: 'main', token: TOKEN2, part: 0, rows: [{ ...lrow('M-R3', [1]), link_idx: [-1] }] })).status, 400);
});

// 63차 리뷰: 링크 묶음은 저장할 때의 도시 링크 판(cities.link_rev)을 찍는다. 링크 [덮어쓰기] 확정·KSA 도로망 md5 바뀜 = 판이 오르고,
// 그 전 판 묶음은 compute_targets link_stale(엔진이 뺀다)·대시보드 link_stale_main·덮어쓰기 결과 link_stale로 알린다. 다시 올리면 새 판.
test('link_groups_stale_after_network_change', async (t) => {
  const s = await setup(t);
  const { a } = await seed(s);
  const lrow = (bid: string, links: number[]) => ({ bid, kind: 'main', polygon: [], link_idx: links, link_box: [46, 24, 46.1, 24.1], link_count: links.length, length_m: 100, rk4_length_m: 0, length_src: 'links' });
  assert.equal((await s.api({ action: 'boundaries_upsert', city_id: a, rows: [lrow('M-R1', [1]), lrow('M-R2', [2])] })).status, 200);
  const revs = async () => snap(s.pg, `select bid, link_rev from boundaries where city_id = $1 and link_idx is not null order by bid`, [a]);
  assert.deepEqual(await revs(), [{ bid: 'M-R1', link_rev: 0 }, { bid: 'M-R2', link_rev: 0 }]);
  const stale = async () => {
    const [{ v }] = (await s.pg.query("select compute_targets('2026-11-08') as v")) as { v: any }[];
    return v.cities.find((c: any) => c.id === a).boundaries.map((b: any) => [b.bid, b.link_stale]);
  };
  assert.deepEqual(await stale(), [['B-1', false], ['B-2', false], ['M-1', false], ['M-R1', false], ['M-R2', false]]);
  await seedFiles(s, networkDir('가시'), [['l-new-shp', 'link.shp', MD5_B], ['l-new-dbf', 'link.dbf', MD5_C]]);
  const ok = await s.api({ action: 'link_overwrite', city_id: a, token: TOKEN, keep: ['link.shp', 'link.dbf'] });
  assert.equal(((await ok.json()) as any).link_stale, 2);
  assert.deepEqual((await stale()).filter(([, v]: any) => v).map(([b]: any) => b), ['M-R1', 'M-R2']);
  for (const fn of ['app_dashboard', 'app_dashboard_light']) {
    const [{ v }] = (await s.pg.query(`select ${fn}('배준호', $1, '2026-11-08') as v`, [a])) as { v: any }[];
    assert.equal(v.link_stale_main, 2, fn);
  }
  // 같은 token 다시(응답이 끊겼던 것) = 판이 또 오르지 않는다
  await s.api({ action: 'link_overwrite', city_id: a, token: TOKEN, keep: ['link.shp', 'link.dbf'] });
  assert.equal(((await s.pg.query('select link_rev from cities where id = $1', [a])) as any[])[0].link_rev, 1);
  // 하나를 새 링크로 다시 올림(upsert) · 하나는 [추가]의 같은 ID 바꾸기(attr_length) → 둘 다 새 판
  await s.api({ action: 'boundaries_upsert', city_id: a, rows: [lrow('M-R1', [3])] });
  assert.deepEqual(await (await s.api({ action: 'link_stale', city_id: a })).json(), { link_stale: 1 });
  await s.api({ action: 'boundaries_attr_length', city_id: a, rows: [{ bid: 'M-R2', length_m: 50, link_idx: [4] }] });
  assert.deepEqual(await (await s.api({ action: 'link_stale', city_id: a })).json(), { link_stale: 0 });
  assert.deepEqual(await revs(), [{ bid: 'M-R1', link_rev: 1 }, { bid: 'M-R2', link_rev: 1 }]);
  // KSA 도로망: 처음(null → md5)은 판 그대로, 다른 md5로 바뀌면 판이 오른다
  await s.pg.query('update cities set network_md5 = $2 where id = $1', [a, MD5_A]);
  assert.deepEqual(await (await s.api({ action: 'link_stale', city_id: a })).json(), { link_stale: 0 });
  await s.pg.query('update cities set network_md5 = $2 where id = $1', [a, MD5_B]);
  assert.deepEqual(await (await s.api({ action: 'link_stale', city_id: a })).json(), { link_stale: 2 });
  assert.equal((await s.api({ action: 'link_stale', city_id: a }, 'surveyor')).status, 403);
});
