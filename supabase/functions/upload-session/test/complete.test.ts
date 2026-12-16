import test from 'node:test';
import assert from 'node:assert/strict';
import { sessions } from '../actions/session.ts';
import { complete } from '../actions/complete.ts';
import { uploadRules } from '../validate.ts';
import { makeDriveStorage, type DriveFile, type Storage } from '../drive.ts';
import { resetTokenCache } from '../google_token.ts';
import { HttpError } from '../errors.ts';
import { dbDir, dirFor, etcDir, etcName } from '../paths.ts';
import { FakeDrive } from './fake_drive.ts';
import { env } from './helpers.ts';

const NOW = new Date('2026-11-02T00:00:00.000Z');
const DAY = '20261102';
const NAME = '배준호';

function setup(): { drive: FakeDrive; storage: Storage } {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch, () => {});
  return { drive, storage };
}

// rel이 놓이는 폴더(dirFor)에 실제로 올려 둔 것처럼 만든다 — drive.ts의 putSmall을 거치므로
// Drive(FakeDrive)가 계산한 진짜 size/md5를 그대로 돌려준다.
async function seedUploaded(storage: Storage, rel: string, content: string, name = NAME): Promise<DriveFile> {
  const segments = rel.split('/');
  const fileName = segments.pop()!;
  const folder = await storage.ensurePath(dirFor(DAY, name, segments));
  await storage.putSmall(folder, fileName, content);
  return (await storage.findFile(folder, fileName))!;
}

test('complete reports manifest files that are missing from Drive', async () => {
  const { storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'db-content');

  const result = await complete(
    storage,
    uploadRules,
    NAME,
    {
      day: DAY,
      files: [
        { rel: 'DB/etc.db', size: etc.size, md5: etc.md5 },
        { rel: 'Log/20261102_x.gwl', size: 5, md5: 'c'.repeat(32) },
      ],
    },
    NOW,
  );

  assert.deepEqual(result, { missing: ['Log/20261102_x.gwl'] });
});

test('a size mismatch counts as missing even when the md5 matches', async () => {
  const { storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');

  const result = await complete(
    storage,
    uploadRules,
    NAME,
    { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size + 1, md5: etc.md5 }] },
    NOW,
  );

  assert.deepEqual(result, { missing: ['DB/etc.db'] });
});

test('a clean match writes link_md5.txt and _manifest.json', async () => {
  const { drive, storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');
  const linkMd5 = 'f'.repeat(32);

  const result = await complete(
    storage,
    uploadRules,
    NAME,
    { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }], link_md5: linkMd5 },
    NOW,
  );

  assert.deepEqual(result, { missing: [] });

  const folder = await storage.ensurePath(dbDir(DAY, NAME));
  const linkFile = [...drive.files.values()].find((f) => f.parent === folder && f.name === 'link_md5.txt');
  assert.equal(linkFile?.content, `${linkMd5}\n`);

  const manifestFile = [...drive.files.values()].find((f) => f.parent === folder && f.name === '_manifest.json');
  const manifest = JSON.parse(manifestFile!.content!);
  assert.equal(manifest.day, DAY);
  assert.equal(manifest.surveyor, NAME);
  assert.deepEqual(manifest.files, [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }]);
  assert.equal(manifest.link_md5, linkMd5);
  assert.equal(manifest.skipped, false);
  assert.equal(manifest.completed_at, NOW.toISOString());
});

test('calling complete twice still leaves exactly one etc.db copy under ETC', async () => {
  const { drive, storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');
  const req = { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }] };

  await complete(storage, uploadRules, NAME, req, NOW);
  await complete(storage, uploadRules, NAME, req, NOW);

  const etcFolder = await storage.ensurePath(etcDir(DAY));
  const copies = [...drive.files.values()].filter((f) => f.parent === etcFolder && f.name === etcName(DAY, NAME));
  assert.equal(copies.length, 1);
});

test('a skipped day writes only the manifest and still calls the hook', async () => {
  const { drive, storage } = setup();
  const seen: unknown[] = [];
  const hook = async (name: string, day: string, summary: unknown) => {
    seen.push({ name, day, summary });
  };

  const result = await complete(storage, uploadRules, NAME, { day: DAY, files: [], skipped: true }, NOW, hook);

  assert.deepEqual(result, { missing: [] });
  assert.deepEqual(seen, [{ name: NAME, day: DAY, summary: { files: 0, bytes: 0, skipped: true, rst_files: 0 } }]);

  const folder = await storage.ensurePath(dbDir(DAY, NAME));
  const created = [...drive.files.values()].filter((f) => f.parent === folder);
  assert.deepEqual(created.map((f) => f.name), ['_manifest.json']);
});

test('an invalid link_md5 is not written to Drive and the manifest records it as null', async () => {
  const { drive, storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');

  await complete(
    storage,
    uploadRules,
    NAME,
    { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }], link_md5: 'not-a-valid-md5' },
    NOW,
  );

  const folder = await storage.ensurePath(dbDir(DAY, NAME));
  const linkFile = [...drive.files.values()].find((f) => f.parent === folder && f.name === 'link_md5.txt');
  assert.equal(linkFile, undefined);

  const manifestFile = [...drive.files.values()].find((f) => f.parent === folder && f.name === '_manifest.json')!;
  const manifest = JSON.parse(manifestFile.content!);
  assert.equal(manifest.link_md5, null);
});

test('the onCompleted hook only fires when nothing is missing', async () => {
  const { storage } = setup();
  const calls: unknown[] = [];
  const hook = async (name: string, day: string, summary: unknown) => {
    calls.push({ name, day, summary });
  };

  await complete(
    storage,
    uploadRules,
    NAME,
    { day: DAY, files: [{ rel: 'DB/etc.db', size: 5, md5: 'a'.repeat(32) }] },
    NOW,
    hook,
  );
  assert.equal(calls.length, 0); // 아무것도 안 올라가 있으니 missing

  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');
  await complete(
    storage,
    uploadRules,
    NAME,
    { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }] },
    NOW,
    hook,
  );
  assert.equal(calls.length, 1);
});

// --- Fix round 1 ---

test('a non-skipped complete with an empty file list is rejected, never treated as clean', async () => {
  const { storage, drive } = setup();

  await assert.rejects(
    () => complete(storage, uploadRules, NAME, { day: DAY, files: [] }, NOW),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'bad_request',
  );
  assert.equal(drive.calls.length, 0); // 검증에서 끝났다 — Drive엔 아무것도 생기지 않는다
});

test('two same-name DB subfolders with the file only in the later one are reported missing', async () => {
  const { drive, storage } = setup();
  const dbDirId = await storage.ensurePath(dbDir(DAY, NAME));
  drive.seedFolder('lateDup', 'DB', dbDirId, '2026-11-02T10:00:00.000Z');
  drive.seedFolder('earlyDup', 'DB', dbDirId, '2026-11-01T00:00:00.000Z');
  drive.seedFile('onlyInLate', 'etc.db', 'lateDup', { content: 'x' });
  const lateFile = drive.files.get('onlyInLate')!;

  const result = await complete(
    storage,
    uploadRules,
    NAME,
    { day: DAY, files: [{ rel: 'DB/etc.db', size: Number(lateFile.size), md5: lateFile.md5! }] },
    NOW,
  );

  // listTree는 가장 먼저 만들어진 'DB'(earlyDup, 비어 있음)만 따라간다 — 나중 중복 폴더의 파일은 안 본다.
  assert.deepEqual(result, { missing: ['DB/etc.db'] });
});

test('skipped is refused with already_uploaded when the day already has a real upload', async () => {
  const { storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');
  await complete(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }] }, NOW);

  await assert.rejects(
    () => complete(storage, uploadRules, NAME, { day: DAY, files: [], skipped: true }, NOW),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'already_uploaded',
  );
});

test('skipped is refused when a prior real completion left only a skipped:false _manifest.json', async () => {
  const { storage } = setup();
  const dbDirId = await storage.ensurePath(dbDir(DAY, NAME));
  await storage.putSmall(
    dbDirId,
    '_manifest.json',
    JSON.stringify({ day: DAY, surveyor: NAME, files: [], link_md5: null, skipped: false, completed_at: NOW.toISOString() }),
  );

  await assert.rejects(
    () => complete(storage, uploadRules, NAME, { day: DAY, files: [], skipped: true }, NOW),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'already_uploaded',
  );
});

test('if the ETC copy fails (quota), neither _manifest.json nor the hook runs', async () => {
  const { drive, storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');
  await storage.ensurePath(etcDir(DAY)); // ETC 폴더를 먼저 만들어 둬서, quota가 copy() 자체에서만 걸리게 한다
  const calls: unknown[] = [];
  const hook = async (...args: unknown[]) => {
    calls.push(args);
  };

  drive.quota = true;

  await assert.rejects(
    () =>
      complete(
        storage,
        uploadRules,
        NAME,
        { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }] },
        NOW,
        hook,
      ),
    (e: unknown) => e instanceof HttpError && e.status === 507 && e.code === 'quota',
  );

  assert.equal(calls.length, 0);
  const folder = await storage.ensurePath(dbDir(DAY, NAME));
  assert.equal([...drive.files.values()].some((f) => f.parent === folder && f.name === '_manifest.json'), false);
});

test('97차: a complete without any link md5 keeps link_md5.txt from a previous run (not removed)', async () => {
  const { drive, storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');
  const dbDirId = await storage.ensurePath(dbDir(DAY, NAME));
  await storage.putSmall(dbDirId, 'link_md5.txt', `${'f'.repeat(32)}\n`); // 이전 완료가 남긴 것

  await complete(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }] }, NOW);

  const linkFile = [...drive.files.values()].find((f) => f.parent === dbDirId && f.name === 'link_md5.txt');
  assert.equal(linkFile?.content, `${'f'.repeat(32)}\n`);
});

test('a manifest with a duplicate rel is rejected before touching Drive', async () => {
  const { storage, drive } = setup();

  await assert.rejects(
    () =>
      complete(
        storage,
        uploadRules,
        NAME,
        {
          day: DAY,
          files: [
            { rel: 'DB/etc.db', size: 5, md5: 'a'.repeat(32) },
            { rel: 'DB/etc.db', size: 5, md5: 'a'.repeat(32) },
          ],
        },
        NOW,
      ),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'bad_request',
  );
  assert.equal(drive.calls.length, 0);
});

test('rels that differ only by case are rejected as duplicates before touching Drive', async () => {
  const { storage, drive } = setup();

  await assert.rejects(
    () =>
      complete(
        storage,
        uploadRules,
        NAME,
        {
          day: DAY,
          files: [
            { rel: 'rst/a.rst', size: 5, md5: 'a'.repeat(32) },
            { rel: 'rst/A.RST', size: 5, md5: 'a'.repeat(32) },
          ],
        },
        NOW,
      ),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'bad_request',
  );
  assert.equal(drive.calls.length, 0);
});

test('a placeholder (sessions asked, never uploaded) is reported missing', async () => {
  const { storage } = setup();
  await sessions(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'DB/etc.db', size: 5, md5: 'a'.repeat(32) }] }, NOW);

  const result = await complete(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'DB/etc.db', size: 5, md5: 'a'.repeat(32) }] }, NOW);

  assert.deepEqual(result, { missing: ['DB/etc.db'] });
});

test('complete matches a rel against the Drive file case-insensitively', async () => {
  const { storage } = setup();
  const rst = await seedUploaded(storage, 'rst/A.rst', 'hello');

  const result = await complete(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'rst/a.rst', size: rst.size, md5: rst.md5 }] }, NOW);

  assert.deepEqual(result, { missing: [] });
});

test('complete validates the request before making any Drive call', async () => {
  const { storage, drive } = setup();

  await assert.rejects(
    () => complete(storage, uploadRules, NAME, 'not-an-object', NOW),
    (e: unknown) => e instanceof HttpError && e.status === 400,
  );
  assert.equal(drive.calls.length, 0);
});

test('an md5-only mismatch counts as missing even when the size matches', async () => {
  const { storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');

  const result = await complete(
    storage,
    uploadRules,
    NAME,
    { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: 'f'.repeat(32) }] },
    NOW,
  );

  assert.deepEqual(result, { missing: ['DB/etc.db'] });
});

test('a changed etc.db replaces the stale ETC copy (remove + copy), leaving exactly one file', async () => {
  const { drive, storage } = setup();
  const first = await seedUploaded(storage, 'DB/etc.db', 'hello');
  await complete(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'DB/etc.db', size: first.size, md5: first.md5 }] }, NOW);

  // 같은 날 두 번째 ROMIO 사본 — 내용이 달라져 etc.db의 md5가 바뀐다 (putSmall이 같은 경로를 덮어쓴다)
  const second = await seedUploaded(storage, 'DB/etc.db', 'hello-updated');
  await complete(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'DB/etc.db', size: second.size, md5: second.md5 }] }, NOW);

  const etcFolder = await storage.ensurePath(etcDir(DAY));
  const copies = [...drive.files.values()].filter((f) => f.parent === etcFolder && f.name === etcName(DAY, NAME));
  assert.equal(copies.length, 1);
  assert.equal(copies[0].md5, second.md5);
});

// --- Drive 폴더 구조 (조사DB/{날짜}/{날짜}_{이름}(조사DB)·{날짜}_ETC) ---

// 파일 id에서 루트까지 이름을 거슬러 올라간 경로.
function pathOf(drive: FakeDrive, id: string): string {
  const names: string[] = [];
  for (let f = drive.files.get(id); f; f = drive.files.get(f.parent)) names.unshift(f.name);
  return names.join('/');
}

function etcFiles(drive: FakeDrive) {
  return [...drive.files.values()].filter((f) => pathOf(drive, f.id).startsWith(`KSA_조사관리/ETC/`) && f.mimeType !== 'application/vnd.google-apps.folder');
}

async function completeEtc(storage: Storage, name: string, content: string) {
  const etc = await seedUploaded(storage, 'DB/etc.db', content, name);
  await complete(storage, uploadRules, name, { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }], link_md5: 'f'.repeat(32) }, NOW);
  return etc;
}

test('a completed day lands in the layout: 조사DB/{day}/{day}_{name}(조사DB) and ETC/{day}_ETC/{day}_{name}_etc.db', async () => {
  const { drive, storage } = setup();
  await completeEtc(storage, NAME, 'hello');

  const files = [...drive.files.values()].filter((f) => f.mimeType !== 'application/vnd.google-apps.folder');
  assert.deepEqual(files.map((f) => pathOf(drive, f.id)).sort(), [
    'KSA_조사관리/ETC/20261102_ETC/20261102_배준호_etc.db',
    'KSA_조사관리/조사DB/20261102/20261102_배준호(조사DB)/DB/etc.db',
    'KSA_조사관리/조사DB/20261102/20261102_배준호(조사DB)/_manifest.json',
    'KSA_조사관리/조사DB/20261102/20261102_배준호(조사DB)/link_md5.txt',
  ]);
});

test("a name with Korean, parentheses and a quote finds its own folders again (escapeQ), no duplicates", async () => {
  const { drive, storage } = setup();
  const odd = "오'길동(2)";

  await completeEtc(storage, odd, 'hello');
  await completeEtc(storage, odd, 'hello');

  const dayFolders = [...drive.files.values()].filter((f) => f.name === `${DAY}_${odd}(조사DB)`);
  assert.equal(dayFolders.length, 1);
  assert.deepEqual(etcFiles(drive).map((f) => f.name), [`${DAY}_${odd}_etc.db`]);
  assert.ok(drive.calls.some((c) => new URL(c.url).searchParams.get('q')?.includes(`name='${DAY}_오\\'길동(2)(조사DB)'`)));
});

test('two surveyors completing the same day each get their own ETC file in one shared day folder', async () => {
  const { drive, storage } = setup();
  const a = await completeEtc(storage, NAME, 'hello-a');
  const b = await completeEtc(storage, '김철수', 'hello-b');

  assert.equal([...drive.files.values()].filter((f) => f.name === `${DAY}_ETC`).length, 1);
  assert.deepEqual(
    etcFiles(drive).map((f) => [f.name, f.md5]).sort(),
    [[etcName(DAY, '김철수'), b.md5], [etcName(DAY, NAME), a.md5]],
  );
});

test("re-running complete with a changed etc.db replaces only that surveyor's ETC file", async () => {
  const { drive, storage } = setup();
  await completeEtc(storage, NAME, 'hello-a');
  await completeEtc(storage, '김철수', 'hello-b');
  const other = etcFiles(drive).find((f) => f.name === etcName(DAY, '김철수'))!;
  const otherBefore = { id: other.id, md5: other.md5 };

  const updated = await completeEtc(storage, NAME, 'hello-a-updated');

  const after = etcFiles(drive);
  assert.equal(after.length, 2);
  assert.equal(after.find((f) => f.name === etcName(DAY, NAME))!.md5, updated.md5);
  const otherAfter = after.find((f) => f.name === etcName(DAY, '김철수'))!;
  assert.deepEqual({ id: otherAfter.id, md5: otherAfter.md5 }, otherBefore);
});

// --- rst는 계산용/rst/{날짜}/{이름} (Task 9) ---

test('complete_verifies_rst_in_calc_folder: rst files are checked in 계산용/rst/{day}/{name}, a wrong md5 is missing as rst/…', async () => {
  const { drive, storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');
  const a = await seedUploaded(storage, 'rst/a.rst', 'rst-a');
  const b = await seedUploaded(storage, 'rst/b.txt', 'rst-b');
  const files = [
    { rel: 'DB/etc.db', size: etc.size, md5: etc.md5 },
    { rel: 'rst/a.rst', size: a.size, md5: a.md5 },
    { rel: 'rst/b.txt', size: b.size, md5: b.md5 },
  ];
  const seen: unknown[] = [];
  const hook = async (_n: string, _d: string, summary: unknown) => {
    seen.push(summary);
  };

  const bad = await complete(storage, uploadRules, NAME, { day: DAY, files: [files[0], files[1], { ...files[2], md5: 'c'.repeat(32) }] }, NOW, hook);
  assert.deepEqual(bad, { missing: ['rst/b.txt'] });

  assert.deepEqual(await complete(storage, uploadRules, NAME, { day: DAY, files }, NOW, hook), { missing: [] });
  assert.deepEqual(seen, [{ files: 3, bytes: etc.size + a.size + b.size, skipped: false, rst_files: 2 }]);
  const folder = (await storage.findPath(dbDir(DAY, NAME)))!;
  const manifest = JSON.parse([...drive.files.values()].find((f) => f.parent === folder && f.name === '_manifest.json')!.content!);
  assert.deepEqual(manifest.files, files); // 대조용 목록엔 rst도 그대로
  assert.ok(![...drive.files.values()].some((f) => f.parent === folder && f.name === 'rst'));
});

test('skipped is refused when the day already has rst in the calc folder', async () => {
  const { storage } = setup();
  await seedUploaded(storage, 'rst/a.rst', 'rst-a');

  await assert.rejects(
    () => complete(storage, uploadRules, NAME, { day: DAY, files: [], skipped: true }, NOW),
    (e: unknown) => e instanceof HttpError && e.status === 400 && e.code === 'already_uploaded',
  );
});

// 97차: exe(broker.complete)는 _link.dat이 없으면 link_md5=None → JSON null을 보낸다. 없음과 같게 받아야 한다(11-12 3명 400).
test('link_md5 null (exe without _link.dat) completes, and a skipped day with null link_md5 too', async () => {
  const { storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');
  const done = await complete(storage, uploadRules, NAME,
    { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }], link_md5: null, skipped: false }, NOW);
  assert.deepEqual(done, { missing: [] });
  const other = setup();
  assert.deepEqual(await complete(other.storage, uploadRules, NAME, { day: DAY, files: [], link_md5: null, skipped: true }, NOW), { missing: [] });
});

// 97차-2: 도시 탭에서 고른 도시의 도로망 md5가 있으면 exe 값 대신 그것을 link_md5.txt로.
test('the picked city network md5 wins over the exe link_md5', async () => {
  const { drive, storage } = setup();
  const etc = await seedUploaded(storage, 'DB/etc.db', 'hello');
  const city = 'c'.repeat(32);
  await complete(storage, uploadRules, NAME,
    { day: DAY, files: [{ rel: 'DB/etc.db', size: etc.size, md5: etc.md5 }], link_md5: null, skipped: false }, NOW,
    undefined, async (day) => (day === DAY ? city : null));
  const folder = await storage.ensurePath(dbDir(DAY, NAME));
  const linkFile = [...drive.files.values()].find((f) => f.parent === folder && f.name === 'link_md5.txt')!;
  assert.equal(linkFile.content, `${city}\n`);
});
