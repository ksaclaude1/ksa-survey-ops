import test from 'node:test';
import assert from 'node:assert/strict';
import { sessions } from '../actions/session.ts';
import { uploadRules, type Rules } from '../validate.ts';
import { HttpError } from '../errors.ts';
import { makeDriveStorage, type Storage } from '../drive.ts';
import { resetTokenCache } from '../google_token.ts';
import { dbDir, dirFor, rstDir, rstRoot } from '../paths.ts';
import { complete } from '../actions/complete.ts';
import { FakeDrive } from './fake_drive.ts';
import { env } from './helpers.ts';

const NOW = new Date('2026-11-02T00:00:00.000Z');
const DAY = '20261102';
const PAST = '20261101';
const NAME = '배준호';
const MD5_A = 'a'.repeat(32);
const MD5_B = 'b'.repeat(32);

type File = { rel: string; size: number; md5: string };

function setup(): { drive: FakeDrive; storage: Storage } {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch, () => {});
  return { drive, storage };
}

function batch(storage: Storage, files: File[], rules: Rules = uploadRules, day = DAY) {
  return sessions(storage, rules, NAME, { day, files }, NOW);
}

// 파일 하나짜리 일괄 요청 — 그 결과 하나를 돌려준다.
async function one(storage: Storage, rel: string, size: number, md5: string, rules: Rules = uploadRules, day = DAY) {
  const { results } = await batch(storage, [{ rel, size, md5 }], rules, day);
  assert.equal(results.length, 1);
  return results[0];
}

// rel이 놓이는 폴더(dirFor: rst/…는 계산용/rst/{day}/{name}, 나머지는 조사DB)에 파일을 심는다. 브로커 자신의 파일(_manifest.json 등)도 같은 방법으로 심는다.
async function seed(
  drive: FakeDrive,
  storage: Storage,
  day: string,
  rel: string,
  opts: { md5?: string; size?: number; content?: string; appProperties?: Record<string, string> },
) {
  const segments = rel.split('/');
  const fileName = segments.pop()!;
  const folder = await storage.ensurePath(dirFor(day, NAME, segments));
  drive.seedFile(`seed-${day}-${rel}`, fileName, folder, opts);
}

function isHttp(status: number, code: string) {
  return (e: unknown) => e instanceof HttpError && e.status === status && e.code === code;
}

// Drive 쓰기 호출(토큰 교환 POST는 빼고).
const writes = (drive: FakeDrive) =>
  drive.calls.filter((c) => (c.method === 'POST' || c.method === 'PATCH') && c.url.startsWith('https://www.googleapis.com/'));

// --- 일괄 발급 ---

test('a batch of a real ROMIO day returns one result per file in request order, with skips mixed in', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10 });
  const files: File[] = [
    { rel: 'DB/etc.db', size: 10, md5: MD5_A },
    { rel: 'Log/20261102_bbaebae123.gwl', size: 10, md5: MD5_A },
    { rel: 'Link/20261102_bbaebae123.link', size: 10, md5: MD5_A },
    ...[7, 8, 9, 10, 11, 12].map((h) => ({ rel: `GPSLog/20261102bbaebae123/GPS20261102${String(h).padStart(2, '0')}.txt`, size: 10, md5: MD5_A })),
  ];

  const { results } = await batch(storage, files);

  assert.deepEqual(results.map((r) => r.rel), files.map((f) => f.rel));
  assert.deepEqual(results[0], { rel: 'DB/etc.db', skip: true });
  for (const r of results.slice(1)) assert.ok('url' in r && r.url.length > 0, r.rel);
});

test('a batch reads the day tree once: one findPath per folder (조사DB, 계산용 rst), listTree only where it exists, no manifest read on today', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10 });
  await seed(drive, storage, DAY, '_manifest.json', { content: JSON.stringify({ skipped: false }) });
  const counts = { findPath: 0, listTree: 0, getText: 0 };
  const spy: Storage = {
    ...storage,
    findPath: (names) => (counts.findPath++, storage.findPath(names)),
    listTree: (id) => (counts.listTree++, storage.listTree(id)),
    getText: (id) => (counts.getText++, storage.getText(id)),
  };
  drive.calls.length = 0;

  await batch(spy, [
    { rel: 'DB/etc.db', size: 10, md5: MD5_B },
    ...[1, 2, 3].map((i) => ({ rel: `Log/20261102_${i}.gwl`, size: 10, md5: MD5_A })),
  ]);

  assert.deepEqual(counts, { findPath: 2, listTree: 1, getText: 0 }); // rst 폴더는 아직 없다 — 목록 조회도 폴더 생성도 없음
  // 폴더 목록 조회(이름 없는 parents 검색)마다 폴더가 하나씩 — 같은 폴더를 두 번 훑지 않았다.
  const listed = drive.calls
    .filter((c) => c.method === 'GET' && !new URL(c.url).searchParams.get('q')?.includes('name='))
    .map((c) => new URL(c.url).searchParams.get('q'));
  assert.equal(new Set(listed).size, listed.length);
});

test('a past day reads the manifest at most once for several replacements', async () => {
  const { drive, storage } = setup();
  const rels = ['Log/20261101_a.gwl', 'Log/20261101_b.gwl', 'Log/20261101_c.gwl'];
  for (const rel of rels) await seed(drive, storage, PAST, rel, { md5: MD5_A, size: 10 });
  await seed(drive, storage, PAST, '_manifest.json', { content: JSON.stringify({ skipped: true }) });

  const { results } = await batch(storage, rels.map((rel) => ({ rel, size: 10, md5: MD5_B })), uploadRules, PAST);

  assert.ok(results.every((r) => 'url' in r));
  assert.equal(drive.calls.filter((c) => c.url.includes('alt=media')).length, 1);
});

test('a batch over the byte cap on its 3rd file is refused whole with 429, before any placeholder or appProperties write', async () => {
  const { drive, storage } = setup();
  const rules = { ...uploadRules, max_bytes_per_day: 100 };
  await seed(drive, storage, DAY, 'Log/20261102_a.gwl', { md5: MD5_A, size: 10 });
  const before = drive.files.size;
  drive.calls.length = 0;

  await assert.rejects(
    () =>
      batch(
        storage,
        [
          { rel: 'Log/20261102_a.gwl', size: 10, md5: MD5_B },
          { rel: 'Log/20261102_b.gwl', size: 40, md5: MD5_A },
          { rel: 'Log/20261102_c.gwl', size: 60, md5: MD5_A },
        ],
        rules,
      ),
    isHttp(429, 'limit'),
  );

  assert.equal(drive.files.size, before);
  assert.deepEqual(writes(drive), []);
  assert.equal(drive.files.get(`seed-${DAY}-Log/20261102_a.gwl`)!.appProperties, undefined);
});

test('if Drive fails on the 2nd startUpload, the batch errors with no urls and the 1st file keeps its new counters', async () => {
  const { drive } = setup();
  let resumable = 0;
  const failing: typeof drive.fetch = async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    if (u.includes('uploadType=resumable') && ++resumable === 2) return new Response('{}', { status: 500 });
    return drive.fetch(url, init);
  };
  const storage = makeDriveStorage(env(), failing, () => {});
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10 });

  await assert.rejects(
    () => batch(storage, [{ rel: 'DB/etc.db', size: 20, md5: MD5_B }, { rel: 'Log/20261102_a.gwl', size: 5, md5: MD5_A }]),
    isHttp(503, 'upstream_busy'), // 12-17: Drive 5xx = 잠깐 뒤 다시(업로더가 다시 시도)
  );

  // 이미 쓴 발급 횟수·선언 크기는 남는다 — 다음 요청의 상한에 계속 잡히는 안전한 쪽.
  assert.deepEqual(drive.files.get(`seed-${DAY}-DB/etc.db`)!.appProperties, { declared: '20', replacements: '1', pending: MD5_B, issued: '1' });
});

test('a batch over the GPSLog folder cap within itself is refused whole', async () => {
  const { drive, storage } = setup();
  const files = ['a', 'b', 'c', 'd'].map((d) => ({ rel: `GPSLog/20261102${d}/GPS2026110201.txt`, size: 1, md5: MD5_A }));

  await assert.rejects(() => batch(storage, files), isHttp(429, 'limit'));
  assert.deepEqual(writes(drive), []);
});

test('new files in one batch share a folder that differs only by case', async () => {
  const { drive, storage } = setup();

  const { results } = await batch(storage, [
    { rel: 'GPSLog/20261102d/GPS2026110201.txt', size: 1, md5: MD5_A },
    { rel: 'GPSLog/20261102D/GPS2026110202.txt', size: 1, md5: MD5_A },
  ]);

  assert.ok(results.every((r) => 'url' in r));
  assert.deepEqual([...drive.files.values()].filter((f) => f.name.toLowerCase() === '20261102d').map((f) => f.name), ['20261102d']);
});

test('a batch with the same rel twice in different case is refused with 400 before any Drive call', async () => {
  const { drive, storage } = setup();

  await assert.rejects(
    () => batch(storage, [{ rel: 'rst/A.rst', size: 1, md5: MD5_A }, { rel: 'rst/a.RST', size: 1, md5: MD5_B }]),
    isHttp(400, 'bad_request'),
  );
  assert.equal(drive.calls.length, 0);
});

test('sessions validates the request before making any Drive call', async () => {
  const { drive, storage } = setup();
  const good = { rel: 'DB/etc.db', size: 10, md5: MD5_A };
  const tooMany = Array.from({ length: 3 }, (_, i) => ({ rel: `Log/20261102_${i}.gwl`, size: 1, md5: MD5_A }));

  for (const [body, rules] of [
    ['not-an-object', uploadRules],
    [{ day: 'not-a-day', files: [good] }, uploadRules],
    [{ day: DAY, files: 'x' }, uploadRules],
    [{ day: DAY, files: [] }, uploadRules],
    [{ day: DAY, files: [good, { rel: 'bogus/x.txt', size: 10, md5: MD5_A }] }, uploadRules],
    [{ day: DAY, files: [{ ...good, md5: 'x' }] }, uploadRules],
    [{ day: DAY, files: tooMany }, { ...uploadRules, max_files_per_day: 2 }],
  ] as [unknown, Rules][]) {
    await assert.rejects(() => sessions(storage, rules, NAME, body, NOW), isHttp(400, 'bad_request'), JSON.stringify(body));
  }
  assert.equal(drive.calls.length, 0);
});

// --- 단건 session에서 옮겨 온 시나리오 (파일 하나짜리 일괄 요청) ---

test('a brand-new file gets a resumable upload url', async () => {
  const { storage } = setup();

  const result = await one(storage, 'DB/etc.db', 10, MD5_A);

  assert.ok('url' in result && result.url.length > 0);
});

test('a file Drive already has with the same md5 is skipped', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10 });

  assert.deepEqual(await one(storage, 'DB/etc.db', 10, MD5_A), { rel: 'DB/etc.db', skip: true });
});

test('a changed md5 reuses the existing Drive id', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10 });

  await one(storage, 'DB/etc.db', 20, MD5_B);

  assert.ok(
    drive.calls.some(
      (c) => c.method === 'PATCH' && c.url.includes('uploadType=resumable') && c.url.includes(encodeURIComponent(`seed-${DAY}-DB/etc.db`)),
    ),
  );
});

test('the surveyor name in the Drive path comes from the token argument, not the request body', async () => {
  const { drive, storage } = setup();

  await sessions(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'DB/etc.db', size: 10, md5: MD5_A }], name: '다른사람' }, NOW);

  assert.ok([...drive.files.values()].some((f) => f.name === `${DAY}_${NAME}(조사DB)`));
  assert.ok(![...drive.files.values()].some((f) => f.name.includes('다른사람')));
});

// --- 하루 상한 (H1) ---

test('a new file over max_files_per_day is refused with 429, broker files are not counted', async () => {
  const { drive, storage } = setup();
  const rules = { ...uploadRules, max_files_per_day: 2 };
  await seed(drive, storage, DAY, 'Log/20261102_a.gwl', { md5: MD5_A, size: 1 });
  await seed(drive, storage, DAY, 'Log/20261102_b.gwl', { md5: MD5_A, size: 1 });
  await seed(drive, storage, DAY, '_manifest.json', { content: '{}' });
  await seed(drive, storage, DAY, 'link_md5.txt', { content: 'x' });
  const before = drive.files.size;

  await assert.rejects(() => one(storage, 'Log/20261102_c.gwl', 1, MD5_B, rules), isHttp(429, 'limit'));
  assert.equal(drive.files.size, before);

  // 이미 있는 rel을 바꿔 올리는 건 개수가 늘지 않는다.
  assert.ok('url' in (await one(storage, 'Log/20261102_a.gwl', 1, MD5_B, rules)));
});

test('total bytes over max_bytes_per_day are refused with 429, a replacement is counted once at the larger size', async () => {
  const { drive, storage } = setup();
  const rules = { ...uploadRules, max_bytes_per_day: 100 };
  await seed(drive, storage, DAY, 'Log/20261102_a.gwl', { md5: MD5_A, size: 60 });

  await assert.rejects(() => one(storage, 'Log/20261102_b.gwl', 41, MD5_B, rules), isHttp(429, 'limit'));
  assert.ok('url' in (await one(storage, 'Log/20261102_b.gwl', 40, MD5_B, rules)));
  // a는 지금 60, b는 선언 40 → a를 61로 바꾸면 101, 60이면 100.
  await assert.rejects(() => one(storage, 'Log/20261102_a.gwl', 61, MD5_B, rules), isHttp(429, 'limit'));
  assert.ok('url' in (await one(storage, 'Log/20261102_a.gwl', 60, MD5_B, rules)));
});

test('collecting upload urls without uploading still hits the file cap (placeholders count)', async () => {
  const { drive, storage } = setup();
  const rules = { ...uploadRules, max_files_per_day: 2 };
  const files = (...rels: string[]) => rels.map((rel) => ({ rel, size: 1, md5: MD5_A }));

  const { results } = await batch(storage, files('Log/20261102_a.gwl', 'Log/20261102_b.gwl'), rules);
  assert.ok(results.every((r) => 'url' in r));
  await assert.rejects(() => batch(storage, files('Log/20261102_c.gwl'), rules), isHttp(429, 'limit'));

  const placeholders = [...drive.files.values()].filter((f) => f.name.endsWith('.gwl'));
  assert.deepEqual(placeholders.map((f) => [f.name, f.appProperties]), [
    ['20261102_a.gwl', { declared: '1', replacements: '0', issued: '1' }],
    ['20261102_b.gwl', { declared: '1', replacements: '0', issued: '1' }],
  ]);
});

test('collecting upload urls without uploading still hits the byte cap (declared sizes count)', async () => {
  const { storage } = setup();
  const rules = { ...uploadRules, max_bytes_per_day: 100 };

  assert.ok('url' in (await one(storage, 'Log/20261102_a.gwl', 60, MD5_A, rules)));
  await assert.rejects(() => one(storage, 'Log/20261102_b.gwl', 41, MD5_A, rules), isHttp(429, 'limit'));
});

test('a replacement sets the declared size and counts replacements, refusing once max_replacements_per_file is reached', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10, appProperties: { declared: '10', replacements: '4' } });

  assert.ok('url' in (await one(storage, 'DB/etc.db', 20, MD5_B)));
  assert.deepEqual(drive.files.get(`seed-${DAY}-DB/etc.db`)!.appProperties, { declared: '20', replacements: '5', pending: MD5_B, issued: '1' });

  await assert.rejects(() => one(storage, 'DB/etc.db', 20, 'c'.repeat(32)), isHttp(429, 'limit'));
  // md5가 같으면 교체가 아니다 — 상한과 무관하게 skip
  assert.deepEqual(await one(storage, 'DB/etc.db', 20, MD5_A), { rel: 'DB/etc.db', skip: true });
});

test('re-requesting a never-uploaded placeholder (restart/retry) is not a replacement', async () => {
  const { drive, storage } = setup();

  for (let i = 0; i < 6; i++) assert.ok('url' in (await one(storage, 'DB/etc.db', 10, MD5_A)), `call ${i + 1}`);

  const placeholder = [...drive.files.values()].find((f) => f.name === 'etc.db')!;
  assert.deepEqual(placeholder.appProperties, { declared: '10', replacements: '0', pending: MD5_A, issued: '6' });
});

test('six replacements of an uploaded file: the 6th is refused with 429', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: '0'.repeat(32), size: 10 });
  const record = drive.files.get(`seed-${DAY}-DB/etc.db`)!;

  for (let i = 1; i <= 5; i++) {
    const md5 = String(i).repeat(32);
    assert.ok('url' in (await one(storage, 'DB/etc.db', 10, md5)));
    record.md5 = md5; // 업로드가 끝난 것처럼 — 실제 내용이 바뀌었다
  }
  await assert.rejects(() => one(storage, 'DB/etc.db', 10, '6'.repeat(32)), isHttp(429, 'limit'));
});

test('a re-request never lowers the declared size, so an old url stays counted', async () => {
  const { drive, storage } = setup();
  const MB = 1024 * 1024;
  const rules = { ...uploadRules, max_bytes_per_day: 300 * MB };

  assert.ok('url' in (await one(storage, 'Log/20261102_a.gwl', 200 * MB, MD5_A, rules)));
  assert.ok('url' in (await one(storage, 'Log/20261102_a.gwl', 1, MD5_A, rules))); // 첫 URL은 아직 살아 있다
  await assert.rejects(() => one(storage, 'Log/20261102_b.gwl', 200 * MB, MD5_A, rules), isHttp(429, 'limit'));

  const a = [...drive.files.values()].find((f) => f.name === '20261102_a.gwl')!;
  assert.equal(a.appProperties!.declared, String(200 * MB));
});

test('retrying the same new content of an uploaded file is not another replacement', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10, appProperties: { declared: '10', replacements: '4' } });

  for (let i = 0; i < 6; i++) assert.ok('url' in (await one(storage, 'DB/etc.db', 10, MD5_B)), `retry ${i + 1}`);
  assert.equal(drive.files.get(`seed-${DAY}-DB/etc.db`)!.appProperties!.replacements, '5');
});

test('six different new contents of an uploaded file without finishing: the 6th is refused with 429', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10 });
  const ask = (i: number) => one(storage, 'DB/etc.db', 10, String(i).repeat(32));

  for (let i = 1; i <= 5; i++) assert.ok('url' in (await ask(i)), `content ${i}`);
  await assert.rejects(() => ask(6), isHttp(429, 'limit'));
});

test('a file Drive reports with an md5 but size 0 counts as not uploaded (no replacement)', async () => {
  const { drive, storage } = setup();
  // 내용 없는 파일에도 Drive가 빈 내용의 md5를 줄 수 있다 — 그래도 업로드된 내용으로 보지 않는다.
  await seed(drive, storage, DAY, 'DB/etc.db', {
    md5: 'd41d8cd98f00b204e9800998ecf8427e',
    size: 0,
    appProperties: { declared: '10', replacements: '5' },
  });

  assert.ok('url' in (await one(storage, 'DB/etc.db', 10, MD5_B)));
  assert.equal(drive.files.get(`seed-${DAY}-DB/etc.db`)!.appProperties!.replacements, '5');
});

test('a 4th distinct GPSLog folder for the day is refused with 429, files in a known folder are fine', async () => {
  const { drive, storage } = setup();
  for (const dir of ['20261102a', '20261102b', '20261102c']) {
    await seed(drive, storage, DAY, `GPSLog/${dir}/GPS2026110201.txt`, { md5: MD5_A, size: 1 });
  }

  await assert.rejects(() => one(storage, 'GPSLog/20261102d/GPS2026110201.txt', 1, MD5_B), isHttp(429, 'limit'));
  assert.ok('url' in (await one(storage, 'GPSLog/20261102A/GPS2026110202.txt', 1, MD5_B))); // 대소문자만 다른 폴더는 같은 폴더
  assert.ok(![...drive.files.values()].some((f) => f.name === '20261102A')); // 대소문자 쌍둥이 폴더를 만들지 않는다
});

test('a rel that differs only by case targets the existing file instead of creating a case-twin', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'rst/A.rst', { md5: MD5_A, size: 10 });

  const result = await one(storage, 'rst/a.RST', 10, MD5_B);

  assert.ok('url' in result && result.url.includes(encodeURIComponent(`seed-${DAY}-rst/A.rst`)));
  assert.deepEqual([...drive.files.values()].filter((f) => f.name.toLowerCase() === 'a.rst').map((f) => f.name), ['A.rst']);
});

// --- 지난날 덮어쓰기 금지 (M1) ---

test('a completed past day refuses a case-different rel of an existing file with 409', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, PAST, 'DB/etc.db', { md5: MD5_A, size: 10 });
  await seed(drive, storage, PAST, '_manifest.json', { content: JSON.stringify({ skipped: false }) });

  await assert.rejects(() => one(storage, 'DB/ETC.DB', 10, MD5_B, uploadRules, PAST), isHttp(409, 'already_completed'));
});

test('a completed past day refuses a different md5 for an existing file with 409, the whole batch with it', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, PAST, 'DB/etc.db', { md5: MD5_A, size: 10 });
  await seed(drive, storage, PAST, '_manifest.json', { content: JSON.stringify({ skipped: false }) });
  drive.calls.length = 0;

  await assert.rejects(
    () =>
      batch(
        storage,
        [
          { rel: 'Log/20261101_a.gwl', size: 10, md5: MD5_A },
          { rel: 'DB/etc.db', size: 10, md5: MD5_B },
        ],
        uploadRules,
        PAST,
      ),
    isHttp(409, 'already_completed'),
  );
  assert.deepEqual(writes(drive), []);
  // 같은 md5면 그냥 skip.
  assert.deepEqual(await one(storage, 'DB/etc.db', 10, MD5_A, uploadRules, PAST), { rel: 'DB/etc.db', skip: true });
});

test('a completed day can still be re-uploaded on the same day', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10 });
  await seed(drive, storage, DAY, '_manifest.json', { content: JSON.stringify({ skipped: false }) });

  assert.ok('url' in (await one(storage, 'DB/etc.db', 10, MD5_B)));
});

test('a past day with a skipped or corrupt manifest is not treated as completed', async () => {
  for (const content of [JSON.stringify({ skipped: true }), '{corrupt']) {
    const { drive, storage } = setup();
    await seed(drive, storage, PAST, 'DB/etc.db', { md5: MD5_A, size: 10 });
    await seed(drive, storage, PAST, '_manifest.json', { content });

    assert.ok('url' in (await one(storage, 'DB/etc.db', 10, MD5_B, uploadRules, PAST)), content);
  }
});

// --- 발급 총량 ---

test('same-md5 re-requests on an uploaded file are refused with 429 once issued x size exceeds the issuance budget', async () => {
  const { drive, storage } = setup();
  const rules = { ...uploadRules, max_issued_bytes_per_day: 100 };
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10 });
  const ask = () => one(storage, 'DB/etc.db', 10, MD5_B, rules);

  // 같은 md5라 교체로는 안 세지만, URL마다 다른 내용을 올릴 수 있으니 발급은 매번 센다: 10 x 10 = 100까지.
  for (let i = 1; i <= 10; i++) assert.ok('url' in (await ask()), `request ${i}`);
  await assert.rejects(ask, isHttp(429, 'limit'));
  assert.deepEqual(drive.files.get(`seed-${DAY}-DB/etc.db`)!.appProperties, {
    declared: '10',
    replacements: '1',
    pending: MD5_B,
    issued: '10',
  });
});

test('re-requesting a placeholder without content is refused with 429 once the issuance budget is used up', async () => {
  const { drive, storage } = setup();
  const rules = { ...uploadRules, max_issued_bytes_per_day: 100 };
  const ask = () => one(storage, 'DB/etc.db', 10, MD5_A, rules);

  for (let i = 1; i <= 10; i++) assert.ok('url' in (await ask()), `request ${i}`);
  await assert.rejects(ask, isHttp(429, 'limit'));
  assert.equal([...drive.files.values()].find((f) => f.name === 'etc.db')!.appProperties!.issued, '10');
});

test('the issuance budget counts every file of the day, so urls on one file block a new one', async () => {
  const { storage } = setup();
  const rules = { ...uploadRules, max_issued_bytes_per_day: 100 };

  for (let i = 0; i < 3; i++) assert.ok('url' in (await one(storage, 'Log/20261102_a.gwl', 30, MD5_A, rules))); // 3 x 30 = 90
  await assert.rejects(() => one(storage, 'Log/20261102_b.gwl', 30, MD5_A, rules), isHttp(429, 'limit')); // 90 + 30 > 100
});

test('the issuance budget counts files issued earlier in the same batch', async () => {
  const { drive, storage } = setup();
  const rules = { ...uploadRules, max_issued_bytes_per_day: 100 };
  const files = ['a', 'b', 'c', 'd'].map((x) => ({ rel: `Log/20261102_${x}.gwl`, size: 30, md5: MD5_A }));

  await assert.rejects(() => batch(storage, files, rules), isHttp(429, 'limit')); // 30 x 4 > 100
  assert.deepEqual(writes(drive), []);
});

test('a normal day (25 files of ~3MB, sent as one batch 4 times) stays well under the real limits', async () => {
  const { drive, storage } = setup();
  const MB = 1024 * 1024;
  const files = Array.from({ length: 25 }, (_, i) => ({ rel: `Log/20261102_${i}.gwl`, size: 3 * MB, md5: MD5_A }));

  for (let attempt = 0; attempt < 4; attempt++) {
    const { results } = await batch(storage, files);
    assert.ok(results.every((r) => 'url' in r), `attempt ${attempt + 1}`);
  }
  const issued = [...drive.files.values()].filter((f) => f.name.endsWith('.gwl')).map((f) => f.appProperties!.issued);
  assert.deepEqual(issued, files.map(() => '4')); // 25 x 4 x 3MB = 300MB, 발급 총량 600MB의 절반
});

// --- rst는 계산용/rst/{날짜}/{이름} (Task 9) ---

function pathOf(drive: FakeDrive, id: string): string {
  const names: string[] = [];
  for (let f = drive.files.get(id); f; f = drive.files.get(f.parent)) names.unshift(f.name);
  return names.join('/');
}

const FOLDER = 'application/vnd.google-apps.folder';
const filePaths = (drive: FakeDrive) =>
  [...drive.files.values()].filter((f) => f.mimeType !== FOLDER).map((f) => pathOf(drive, f.id)).sort();

// 계산용/rst 밑에 날짜 폴더(안에 조사자 폴더·파일 하나)를 심는다.
async function seedRstDay(drive: FakeDrive, storage: Storage, folderName: string) {
  const root = await storage.ensurePath(rstRoot());
  drive.seedFolder(`d-${folderName}`, folderName, root);
  drive.seedFolder(`n-${folderName}`, NAME, `d-${folderName}`);
  drive.seedFile(`f-${folderName}`, 'x.rst', `n-${folderName}`, { content: 'x' });
}

test('rst_goes_to_calc_folder: rst files land in 계산용/rst/{day}/{name}, never under the 조사DB folder', async () => {
  const { drive, storage } = setup();

  const { results } = await batch(storage, [
    { rel: 'DB/etc.db', size: 10, md5: MD5_A },
    { rel: 'rst/A.rst', size: 10, md5: MD5_A },
    { rel: 'rst/B.txt', size: 10, md5: MD5_A },
  ]);

  assert.ok(results.every((r) => 'url' in r));
  assert.deepEqual(filePaths(drive), [
    'KSA_조사관리/시스템/계산용/rst/20261102/배준호/A.rst', // 14차: 새 Drive면 시스템 밑에
    'KSA_조사관리/시스템/계산용/rst/20261102/배준호/B.txt',
    'KSA_조사관리/조사DB/20261102/20261102_배준호(조사DB)/DB/etc.db',
  ]);
  const dbDirId = (await storage.findPath(dbDir(DAY, NAME)))!;
  assert.ok(![...drive.files.values()].some((f) => f.parent === dbDirId && f.name.toLowerCase() === 'rst'));

  // 다시 청하면 계산용 폴더의 자리표시가 같은 rel로 보인다 — 새 파일을 또 만들지 않고 그것을 다시 쓴다.
  const again = await batch(storage, [{ rel: 'rst/A.rst', size: 10, md5: MD5_A }]);
  assert.ok('url' in again.results[0]);
  const placeholders = [...drive.files.values()].filter((f) => f.name === 'A.rst');
  assert.equal(placeholders.length, 1);
  assert.equal(placeholders[0].appProperties!.issued, '2');
});

test('rst_counts_in_daily_limits: files, bytes and replacements in the calc folder count against the day caps', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'Log/20261102_a.gwl', { md5: MD5_A, size: 1 });
  await seed(drive, storage, DAY, 'rst/A.rst', { md5: MD5_A, size: 60, appProperties: { declared: '60', replacements: '5' } });

  await assert.rejects(() => one(storage, 'Log/20261102_b.gwl', 1, MD5_B, { ...uploadRules, max_files_per_day: 2 }), isHttp(429, 'limit'));
  await assert.rejects(() => one(storage, 'rst/B.rst', 40, MD5_B, { ...uploadRules, max_bytes_per_day: 100 }), isHttp(429, 'limit'));
  await assert.rejects(() => one(storage, 'rst/A.rst', 60, MD5_B), isHttp(429, 'limit')); // 교체 6번째
  assert.deepEqual(await one(storage, 'rst/a.RST', 60, MD5_A), { rel: 'rst/a.RST', skip: true }); // 대소문자 무시
});

test('rst on a completed past day: a changed rst is refused with 409', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, PAST, 'rst/A.rst', { md5: MD5_A, size: 10 });
  await seed(drive, storage, PAST, '_manifest.json', { content: JSON.stringify({ skipped: false }) });

  await assert.rejects(() => one(storage, 'rst/A.rst', 10, MD5_B, uploadRules, PAST), isHttp(409, 'already_completed'));
});

test('old_rst_days_removed: creating the day rst folder removes date folders more than 7 days old, keeps the rest', async () => {
  const { drive, storage } = setup();
  for (const d of ['20261025', '20261001', '20261026', 'misc', '20261399', '2026102']) await seedRstDay(drive, storage, d);
  const outside = await storage.ensurePath(['KSA_조사관리', '조사DB', '20261001']); // 계산용/rst 밖의 옛 날짜 폴더

  await one(storage, 'rst/A.rst', 10, MD5_A);

  const rootId = (await storage.findPath(rstRoot()))!;
  const left = [...drive.files.values()].filter((f) => f.parent === rootId).map((f) => f.name).sort();
  assert.deepEqual(left, ['2026102', '20261026', '20261102', '20261399', 'misc']); // 20261102 = 방금 만든 그날 폴더
  assert.ok(drive.files.has(outside));
  assert.ok(!drive.files.has('f-20261025')); // 폴더 안 파일까지 사라졌다

  // 그날 폴더가 이미 있으면 정리하지 않는다(sessions 한 번에 최대 한 번, 새로 만들 때만).
  await seedRstDay(drive, storage, '20261020');
  await one(storage, 'rst/B.rst', 10, MD5_A);
  assert.ok(drive.files.has('d-20261020'));
});

test('keep_old_rst: with RST_CLEANUP_OFF (106차 전체 다시 계산) old rst date folders are not removed', async () => {
  const { drive, storage } = setup();
  await seedRstDay(drive, storage, '20261001');
  await sessions(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'rst/A.rst', size: 10, md5: MD5_A }] }, NOW,
    console.error, async () => null, true);
  assert.ok(drive.files.has('d-20261001'));
});

test('old rst cleanup uses the earlier of the upload day and today, so a tomorrow upload never removes a still-uploadable day', async () => {
  const { drive, storage } = setup();
  await seedRstDay(drive, storage, '20261026'); // 오늘(1102) - 7: 아직 올릴 수 있는 날

  await one(storage, 'rst/A.rst', 10, MD5_A, uploadRules, '20261103');

  assert.ok(drive.files.has('d-20261026'));
});

test('cleanup_failure_does_not_block: a failing delete is logged in one line and the batch still gets its urls', async () => {
  const { drive, storage } = setup();
  await seedRstDay(drive, storage, '20261020');
  await seedRstDay(drive, storage, '20261021');
  drive.failDeletes = true;
  const lines: unknown[][] = [];
  const log = (...a: unknown[]) => void lines.push(a);

  const { results } = await sessions(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'rst/A.rst', size: 10, md5: MD5_A }] }, NOW, log);

  assert.ok('url' in results[0]);
  assert.deepEqual(lines, [['rst_cleanup_failed', '20261020'], ['rst_cleanup_failed', '20261021']]);
  assert.ok(drive.files.has('d-20261020'));
});

test('cleanup_failure_does_not_block: a failing folder listing is logged and the batch still gets its urls', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  // 계산용/rst 밑 날짜 폴더 목록(이름 없는 폴더 검색)만 실패시킨다.
  const failing: typeof drive.fetch = async (url, init) => {
    const q = new URL(typeof url === 'string' ? url : url.toString()).searchParams.get('q') ?? '';
    if (q.includes('in parents') && !q.includes('name=') && q.includes("mimeType='application/vnd.google-apps.folder'")) {
      return new Response('{}', { status: 500 });
    }
    return drive.fetch(url, init);
  };
  const storage = makeDriveStorage(env(), failing, () => {});
  await seedRstDay(drive, storage, '20261020');
  const lines: unknown[][] = [];
  const log = (...a: unknown[]) => void lines.push(a);

  const { results } = await sessions(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'rst/A.rst', size: 10, md5: MD5_A }] }, NOW, log);

  assert.ok('url' in results[0]);
  assert.deepEqual(lines, [['rst_cleanup_failed', DAY]]);
  assert.ok(drive.files.has('d-20261020'));
});

test('old_exe_without_rst_ok: a day without rst never creates the calc folder, cleans nothing and completes normally', async () => {
  const { drive, storage } = setup();
  await seedRstDay(drive, storage, '20261001'); // 정리 대상이 있어도 rst를 안 올리면 건드리지 않는다

  const { results } = await batch(storage, [{ rel: 'DB/etc.db', size: 10, md5: MD5_A }]);
  assert.ok('url' in results[0]);
  assert.equal(await storage.findPath(rstDir(DAY, NAME)), null);
  assert.ok(drive.files.has('d-20261001'));

  const etc = [...drive.files.values()].find((f) => f.name === 'etc.db')!;
  Object.assign(etc, { content: 'x', md5: MD5_A, size: '10' }); // 업로드가 끝난 것처럼
  const done = await complete(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'DB/etc.db', size: 10, md5: MD5_A }] }, NOW);
  assert.deepEqual(done, { missing: [] });
  assert.equal(await storage.findPath(rstDir(DAY, NAME)), null);
});

// --- 43차: 업로더에서 날짜를 골라 지난 자료 올리기 ---

test('picked_day_window: 14일 전까지 받고, 그보다 앞·미래(시계 여유 1일 너머)는 400', async () => {
  const { storage } = setup();
  const rel = (day: string) => `Log/${day}_a.gwl`;
  for (const day of ['20261019', '20261026', '20261102']) {
    assert.ok('url' in (await one(storage, rel(day), 10, MD5_A, uploadRules, day)), day);
  }
  for (const day of ['20261018', '20261104']) {
    await assert.rejects(() => one(storage, rel(day), 10, MD5_A, uploadRules, day), isHttp(400, 'bad_request'), day);
  }
});

test('picked_past_day_replace: 이미 끝낸 12일 전 날도 edit면 바뀐 파일을 교체한다(edit 없으면 409)', async () => {
  const { drive, storage } = setup();
  const OLD = '20261021';
  await seed(drive, storage, OLD, 'DB/etc.db', { md5: MD5_A, size: 10 });
  await seed(drive, storage, OLD, '_manifest.json', { content: JSON.stringify({ skipped: false }) });
  await assert.rejects(() => one(storage, 'DB/etc.db', 10, MD5_B, uploadRules, OLD), isHttp(409, 'already_completed'));
  const { results } = await sessions(storage, uploadRules, NAME, { day: OLD, files: [{ rel: 'DB/etc.db', size: 10, md5: MD5_B }], edit: true }, NOW);
  assert.ok('url' in results[0]);
});

test('b48: 파일 없는 날 stateOf가 없음이면 edit여도 409 marked_none(아무것도 안 씀), 완료·모름이면 그대로', async () => {
  const { drive, storage } = setup();
  const files = [{ rel: 'DB/etc.db', size: 10, md5: MD5_A }];
  const none = async () => '없음';
  await assert.rejects(sessions(storage, uploadRules, NAME, { day: DAY, files }, NOW, () => {}, none), isHttp(409, 'marked_none'));
  assert.equal(writes(drive).length, 0);
  await assert.rejects(sessions(storage, uploadRules, NAME, { day: DAY, files, edit: true }, NOW, () => {}, none), isHttp(409, 'marked_none'));
  const { results } = await sessions(storage, uploadRules, NAME, { day: DAY, files, edit: true }, NOW, () => {}, async () => null);
  assert.ok('url' in results[0]);
  const done = await sessions(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'Link/20261102_bbaebae123.link', size: 10, md5: MD5_A }] }, NOW, () => {}, async () => '완료');
  assert.equal(done.results.length, 1);
});

test('b48 리뷰 I1: 그날 폴더에 이미 파일이 있으면(올리는 중에 누가 없음을 누름) 없음이어도 막지 않는다', async () => {
  const { drive, storage } = setup();
  await seed(drive, storage, DAY, 'DB/etc.db', { md5: MD5_A, size: 10 });
  let asked = 0;
  const none = async () => { asked++; return '없음'; };
  const { results } = await sessions(storage, uploadRules, NAME, { day: DAY, files: [{ rel: 'Link/20261102_bbaebae123.link', size: 10, md5: MD5_A }] }, NOW, () => {}, none);
  assert.ok('url' in results[0]);
  assert.equal(asked, 0); // 파일이 있는 날엔 묻지도 않는다
});
