// [조사DB 수정](5차 D): 끝낸 날을 다시 올리기. edit:true일 때만 지난 완료일 교체를 받고, 받은 뒤에도 size·md5 대조는
// 그대로, 상한은 바뀐 만큼만, Drive에만 남은 파일은 지우지 않고 drive_only로 알려 준다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sessions } from '../actions/session.ts';
import { complete, type CompletedSummary } from '../actions/complete.ts';
import { uploadRules } from '../validate.ts';
import { makeDriveStorage, type Storage } from '../drive.ts';
import { resetTokenCache } from '../google_token.ts';
import { HttpError } from '../errors.ts';
import { dbDir, dirFor, etcDir, etcName } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { env } from './helpers.ts';

const NOW = new Date('2026-11-02T00:00:00.000Z');
const PAST = '20261101';
const NAME = '배준호';
const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const meta = (rel: string, content: string) => ({ rel, size: Buffer.byteLength(content), md5: md5(content) });

function isHttp(status: number, code: string) {
  return (e: unknown) => e instanceof HttpError && e.status === status && e.code === code;
}

function setup(): { drive: FakeDrive; storage: Storage } {
  resetTokenCache();
  const drive = new FakeDrive();
  return { drive, storage: makeDriveStorage(env(), drive.fetch, () => {}) };
}

async function put(storage: Storage, rel: string, content: string): Promise<void> {
  const segs = rel.split('/');
  const name = segs.pop()!;
  await storage.putSmall(await storage.ensurePath(dirFor(PAST, NAME, segs)), name, content);
}

// 지난날을 정상으로 끝내 둔다: etc.db·주행 로그·링크.
async function completedPast(storage: Storage, seen: CompletedSummary[] = []) {
  const files = { 'DB/etc.db': 'old-db', 'Log/20261101_a.gwl': 'log', 'Link/20261101_a.link': 'link' };
  for (const [rel, c] of Object.entries(files)) await put(storage, rel, c);
  const req = { day: PAST, files: Object.entries(files).map(([r, c]) => meta(r, c)) };
  assert.deepEqual(await complete(storage, uploadRules, NAME, req, NOW, async (_n, _d, s) => void seen.push(s)), { missing: [] });
}

test('edit_flag_relaxes_past_completed_day: without edit the replacement is 409, with edit it gets a url', async () => {
  const { storage } = setup();
  await completedPast(storage);
  const files = [meta('DB/etc.db', 'new-db!'), meta('Log/20261101_a.gwl', 'log')];

  await assert.rejects(() => sessions(storage, uploadRules, NAME, { day: PAST, files }, NOW), isHttp(409, 'already_completed'));
  const { results } = await sessions(storage, uploadRules, NAME, { day: PAST, files, edit: true }, NOW);

  assert.ok('url' in results[0]);
  assert.deepEqual(results[1], { rel: 'Log/20261101_a.gwl', skip: true }); // 같은 파일은 건너뜀
  await assert.rejects(() => sessions(storage, uploadRules, NAME, { day: PAST, files, edit: 'yes' }, NOW), isHttp(400, 'bad_request'));
  await assert.rejects(() => complete(storage, uploadRules, NAME, { day: PAST, files, edit: 1 }, NOW), isHttp(400, 'bad_request'));
});

test('edit_recomplete: replaced file is verified, second complete is accepted with the latest manifest, Drive-only files are kept and listed', async () => {
  const { drive, storage } = setup();
  const seen: CompletedSummary[] = [];
  await completedPast(storage, seen);
  // 새 폴더엔 링크가 없다(Drive에만 남음) + rst 하나 새로.
  const files = [meta('DB/etc.db', 'new-db!'), meta('Log/20261101_a.gwl', 'log'), meta('rst/a.rst', 'rst')];
  const { results } = await sessions(storage, uploadRules, NAME, { day: PAST, files, edit: true }, NOW);

  // 올리기 전 complete: 교체분·새 파일은 아직 Drive 실물이 달라 missing(누락 0이 아니면 완료가 아니다).
  const before = await complete(storage, uploadRules, NAME, { day: PAST, files, edit: true }, NOW);
  assert.deepEqual(before, { missing: ['DB/etc.db', 'rst/a.rst'] });

  for (const [i, content] of [[0, 'new-db!'], [2, 'rst']] as const) {
    const r = results[i];
    assert.ok('url' in r);
    assert.equal((await drive.fetch(r.url, { method: 'PUT', headers: { Authorization: `Bearer ${drive.accessToken}` }, body: content })).status, 200);
  }
  const after = await complete(storage, uploadRules, NAME, { day: PAST, files, edit: true }, NOW, async (_n, _d, s) => void seen.push(s));

  assert.deepEqual(after, { missing: [], drive_only: ['Link/20261101_a.link'] });
  assert.deepEqual(seen.map((s) => [s.files, s.rst_files]), [[3, 0], [3, 1]]); // 기록은 최신 것으로 다시
  const dbFolder = await storage.ensurePath(dbDir(PAST, NAME));
  const manifest = [...drive.files.values()].find((f) => f.parent === dbFolder && f.name === '_manifest.json')!;
  assert.deepEqual(JSON.parse(manifest.content!).files.map((f: { md5: string }) => f.md5), files.map((f) => f.md5));
  const link = [...drive.files.values()].filter((f) => f.name === '20261101_a.link');
  assert.equal(link.length, 1); // 지우지 않았다
  const etcFolder = await storage.ensurePath(etcDir(PAST));
  const etc = [...drive.files.values()].filter((f) => f.parent === etcFolder && f.name === etcName(PAST, NAME));
  assert.deepEqual(etc.map((f) => f.md5), [md5('new-db!')]); // ETC 사본은 새 etc.db로 하나
});

test('edit_without_flag_keeps_old_complete_shape: an ordinary re-complete answers { missing: [] } only', async () => {
  const { storage } = setup();
  await completedPast(storage);
  const files = [meta('DB/etc.db', 'old-db')];
  assert.deepEqual(await complete(storage, uploadRules, NAME, { day: PAST, files }, NOW), { missing: [] });
});

test('edit_quota_counts_only_new_bytes: a day at the byte cap can still replace a file of the same size, not add one', async () => {
  const { storage } = setup();
  await completedPast(storage);
  const total = ['old-db', 'log', 'link'].reduce((s, c) => s + c.length, 0);
  const rules = { ...uploadRules, max_bytes_per_day: total };
  const same = [meta('DB/etc.db', 'new-db'), meta('Log/20261101_a.gwl', 'log'), meta('Link/20261101_a.link', 'link')];

  const { results } = await sessions(storage, rules, NAME, { day: PAST, files: same, edit: true }, NOW);
  assert.ok('url' in results[0]);
  assert.deepEqual(results.slice(1).map((r) => 'skip' in r), [true, true]);

  const more = [...same, meta('Log/20261101_b.gwl', 'x')];
  await assert.rejects(() => sessions(storage, rules, NAME, { day: PAST, files: more, edit: true }, NOW), isHttp(429, 'limit'));
});

test('skipped day becomes an upload day: complete with files after a skipped manifest is accepted', async () => {
  const { storage } = setup();
  assert.deepEqual(await complete(storage, uploadRules, NAME, { day: PAST, files: [], skipped: true }, NOW), { missing: [] });
  await put(storage, 'DB/etc.db', 'db');
  const res = await complete(storage, uploadRules, NAME, { day: PAST, files: [meta('DB/etc.db', 'db')], edit: true }, NOW);
  assert.deepEqual(res, { missing: [], drive_only: [] });
  // 되돌려 '없음'으로는 못 간다(파일이 있음).
  await assert.rejects(() => complete(storage, uploadRules, NAME, { day: PAST, files: [], skipped: true }, NOW), isHttp(400, 'already_uploaded'));
});

test('edit_keeps_old_revision: an edit replacement pins the current head revision forever, a normal replacement does not', async () => {
  const { drive, storage } = setup();
  await completedPast(storage);
  const etcId = [...drive.files.values()].find((f) => f.name === 'etc.db' && f.content === 'old-db')!.id;
  const files = [meta('DB/etc.db', 'new-db!'), meta('Log/20261101_a.gwl', 'log')];

  await sessions(storage, uploadRules, NAME, { day: PAST, files, edit: true }, NOW);
  assert.deepEqual(drive.keptRevisions, [`${etcId}/r-${md5('old-db')}`]); // 바뀌는 etc.db만, 같은 로그는 아님

  const today = setup();
  const etc = meta('DB/etc.db', 'x');
  await today.storage.putSmall(await today.storage.ensurePath(dirFor('20261102', NAME, ['DB'])), 'etc.db', 'x');
  await sessions(today.storage, uploadRules, NAME, { day: '20261102', files: [{ ...etc, md5: md5('y') }] }, NOW);
  assert.deepEqual(today.drive.keptRevisions, []);
});

test('edit_keep_revision_failure_never_blocks: the revision call fails, it is logged in one line and the url is still issued', async () => {
  const { drive, storage } = setup();
  await completedPast(storage);
  drive.failRevisions = true;
  const logs: unknown[][] = [];

  const { results } = await sessions(storage, uploadRules, NAME, { day: PAST, files: [meta('DB/etc.db', 'new-db!')], edit: true }, NOW,
    (...args: unknown[]) => void logs.push(args));

  assert.ok('url' in results[0]);
  assert.deepEqual(drive.keptRevisions, []);
  assert.deepEqual(logs.at(-1), ['keep_revision_failed', PAST]);
});

test('drive_only skips empty placeholders left by abandoned upload urls', async () => {
  const { storage } = setup();
  await completedPast(storage);
  // 새 파일 주소만 받고 안 올림 → Drive엔 내용 없는 자리표시만 남는다.
  await sessions(storage, uploadRules, NAME, { day: PAST, files: [meta('Log/20261101_b.gwl', 'never')], edit: true }, NOW);
  const files = [meta('DB/etc.db', 'old-db'), meta('Log/20261101_a.gwl', 'log')];

  const res = await complete(storage, uploadRules, NAME, { day: PAST, files, edit: true }, NOW);
  assert.deepEqual(res, { missing: [], drive_only: ['Link/20261101_a.link'] });
});
