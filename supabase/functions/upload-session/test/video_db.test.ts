import test from 'node:test';
import assert from 'node:assert/strict';
import { VIDEO_DB_ACTIONS, videoRules } from '../actions/video_db.ts';
import { makeDriveStorage, type Storage } from '../drive.ts';
import { resetTokenCache } from '../google_token.ts';
import { etcDir, videoDbDir } from '../paths.ts';
import type { AppCtx } from '../actions/app.ts';
import { FakeDrive } from './fake_drive.ts';
import { env } from './helpers.ts';

const NOW = new Date('2026-11-26T09:00:00.000Z');
const DAY = '20261120'; // 지난 날
const LABEL = '말릭1';

function setup() {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch, () => {});
  const calls: [string, unknown][] = [];
  const dispatched: string[] = [];
  const ctx = {
    db: { rpc: async (n: string, a: unknown) => (calls.push([n, a]), 5) },
    name: '관리자', now: NOW, storage, origin: null, log: () => {},
    env: { ...env(), GITHUB_REPO: 'owner/repo', GITHUB_TOKEN: 't' },
    fetchFn: async (url: string | URL | Request) => (dispatched.push(String(url)), new Response(null, { status: 204 })),
  } as unknown as AppCtx;
  return { storage, ctx, calls, dispatched };
}

async function seed(storage: Storage, rel: string, content: string) {
  const seg = rel.split('/');
  const name = seg.pop()!;
  const folder = await storage.ensurePath([...videoDbDir(DAY, LABEL), ...seg]);
  await storage.putSmall(folder, name, content);
  return (await storage.findFile(folder, name))!;
}

test('152차 video_sessions: 영상조사DB/{날짜}/{날짜}_{label}(조사DB) 밑에 주소, 같은 md5는 skip, 이름·rst 검사', async () => {
  const { storage, ctx } = setup();
  const etc = await seed(storage, 'DB/etc.db', 'etc');
  const r = await VIDEO_DB_ACTIONS.video_sessions(ctx, {
    day: DAY, label: LABEL,
    files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }, { rel: 'Log/20261120_a.gwl', size: 3, md5: 'a'.repeat(32) }],
  }) as { results: { rel: string; url?: string; skip?: true }[] };
  assert.deepEqual(r.results[0], { rel: 'DB/etc.db', skip: true });
  assert.ok(r.results[1].url);
  assert.ok(await storage.findPath([...videoDbDir(DAY, LABEL), 'DB']));
  for (const bad of [{ label: 'a/b' }, { label: '' }, { label: 'x(y)' }, { files: [{ rel: 'rst/A.txt.rst', size: 3, md5: 'a'.repeat(32) }] }]) {
    await assert.rejects(VIDEO_DB_ACTIONS.video_sessions(ctx, {
      day: DAY, label: LABEL, files: [{ rel: 'DB/etc.db', size: 3, md5: 'a'.repeat(32) }], ...bad,
    }), /bad_request/);
  }
});

test('12-13 video_sessions: 고른 다른 날 파일·GPSLog 폴더도 그 날 폴더로, 상한은 날 수만큼', async () => {
  const { ctx } = setup();
  const md5 = 'a'.repeat(32);
  const files = ['Log/20261118_a.gwl', 'Link/20261119_x.link', 'GPSLog/20261118/GPS2026111801.txt',
    'GPSLog/20261119_2/GPS2026111901.txt', 'GPSLog/20261119/GPS2026111901.txt', 'GPSLog/20261120/GPS2026112001.txt',
    'GPSLog/20261120_2/GPS2026112001.txt'].map((rel) => ({ rel, size: 3, md5 }));
  const r = await VIDEO_DB_ACTIONS.video_sessions(ctx, { day: DAY, label: LABEL, files }) as { results: { url?: string }[] };
  assert.equal(r.results.filter((x) => x.url).length, files.length); // GPSLog 폴더 5개 > 3 — 3일치라 9까지
  assert.equal(videoRules(['DB/etc.db']).max_gpslog_dirs_per_day, 3);
  assert.equal(videoRules(['Log/20261118_a.gwl', 'GPSLog/20261119/GPS2026111901.txt']).max_bytes_per_day, 2 * 314572800);
  await assert.rejects(VIDEO_DB_ACTIONS.video_sessions(ctx, {
    day: DAY, label: LABEL, files: [{ rel: 'Log/2026111_a.gwl', size: 3, md5 }], // 7자리 — 날짜 모양 아님
  }), /bad_request/);
});

test('152차 video_complete: 빠진 것 → missing, 다 있으면 etc.db를 ETC 날짜 폴더에 _영상_etc.db로 + 지난 날은 etc_merge_queue', async () => {
  const { storage, ctx, calls, dispatched } = setup();
  const etc = await seed(storage, 'DB/etc.db', 'etc');
  const files = [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }];
  assert.deepEqual(await VIDEO_DB_ACTIONS.video_complete(ctx, {
    day: DAY, label: LABEL, files: [...files, { rel: 'Log/20261120_a.gwl', size: 3, md5: 'a'.repeat(32) }],
  }), { missing: ['Log/20261120_a.gwl'] });
  assert.equal(calls.length, 0);
  assert.deepEqual(await VIDEO_DB_ACTIONS.video_complete(ctx, { day: DAY, label: LABEL, files }), { missing: [] });
  const etcFolder = (await storage.findPath(etcDir(DAY)))!;
  assert.equal((await storage.findFile(etcFolder, `${DAY}_${LABEL}_영상_etc.db`))?.md5, etc.md5);
  assert.deepEqual(calls, [['etc_merge_queue', { p_day: '2026-11-20', p_force: false }],
    ['video_upload_record', { p_day: '2026-11-20', p_name: LABEL }], // 155차 제출 줄 「영상 완료」
    ['video_sheet_targets', {}]]); // 174차 영상조사 시트 연동(주소 저장된 도시 없음 → 거기서 끝)
  assert.equal(dispatched.length, 1);
  assert.ok(await storage.findFile((await storage.findPath(videoDbDir(DAY, LABEL)))!, '_manifest.json'));
});
