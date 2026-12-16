import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeTxt, escapeQ, makeDriveStorage } from '../drive.ts';
import { resetTokenCache } from '../google_token.ts';
import { HttpError } from '../errors.ts';
import { env } from './helpers.ts';
import { FakeDrive } from './fake_drive.ts';

test('escapeQ escapes backslash before quote', () => {
  assert.equal(escapeQ("a'b\\c"), "a\\'b\\\\c");
});

test('ensurePath creates each folder once and reuses it on the next call', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch);

  const first = await storage.ensurePath(['조사DB', '20261102']);
  const second = await storage.ensurePath(['조사DB', '20261102']);

  assert.equal(first, second);
  assert.equal([...drive.files.values()].length, 2); // 조사DB, 20261102 — 중복 생성 없음
});

test('duplicate folders pick the earliest by createdTime', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFolder('late', 'Dup', 'root', '2026-11-02T10:00:00.000Z');
  drive.seedFolder('early', 'Dup', 'root', '2026-11-01T00:00:00.000Z');
  const storage = makeDriveStorage(env(), drive.fetch);

  const id = await storage.ensurePath(['Dup']);

  assert.equal(id, 'early');
});

test('quota blocks the create (write) call but not the search (read) before it', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.quota = true;
  const storage = makeDriveStorage(env(), drive.fetch);

  await assert.rejects(
    () => storage.ensurePath(['A']),
    (e: unknown) => e instanceof HttpError && e.status === 507 && e.code === 'quota',
  );

  const nonTokenCalls = drive.calls.filter((c) => !c.url.startsWith('https://oauth2.googleapis.com/token'));
  assert.equal(nonTokenCalls.length, 2);
  assert.equal(nonTokenCalls[0].method, 'GET'); // 검색은 통과
  assert.equal(nonTokenCalls[1].method, 'POST'); // 생성에서만 막힘
});

test('findPath returns the earliest same-name folder chain, or null without creating anything', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFolder('late', 'A', 'root', '2026-01-02T00:00:00.000Z');
  drive.seedFolder('early', 'A', 'root', '2026-01-01T00:00:00.000Z');
  drive.seedFolder('b', 'B', 'early');
  const storage = makeDriveStorage(env(), drive.fetch);
  const before = drive.files.size;

  assert.equal(await storage.findPath(['A', 'B']), 'b');
  assert.equal(await storage.findPath(['A', 'C']), null);
  assert.equal(await storage.findPath(['Z', 'B']), null);
  assert.equal(drive.files.size, before);
  assert.ok(!drive.calls.some((c) => c.method === 'POST' && !c.url.startsWith('https://oauth2')));
});

// 12-17 점검: Drive 5xx = 잠깐 기다리면 되는 일 → 503 upstream_busy(읽기는 두 번 더 해 본 뒤). 원문·토큰은 여전히 안 남긴다.
test('google 5xx maps to HttpError(503, upstream_busy) after retries, without leaking the body or token', async () => {
  resetTokenCache();
  const sensitive = 'SECRET_INTERNAL_DETAIL_12345';
  const logged: unknown[][] = [];
  const fetchFn: typeof fetch = async (url) => {
    const u = url.toString();
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'super-secret-token', expires_in: 3600 }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { message: sensitive, errors: [{ reason: 'backendError', message: sensitive }] } }), {
      status: 500,
    });
  };
  const storage = makeDriveStorage(env(), fetchFn, (...args: unknown[]) => logged.push(args));

  await assert.rejects(
    () => storage.ensurePath(['A']),
    (e: unknown) => e instanceof HttpError && e.status === 503 && e.code === 'upstream_busy' && !e.message.includes(sensitive),
  );

  const loggedText = logged.flat().join(' ');
  assert.deepEqual(logged, Array(3).fill(['drive', 500, 'backendError'])); // 상태와 reason만(읽기 3번) — 구글 원문은 서버 로그에도 남기지 않는다
  assert.ok(!loggedText.includes(sensitive));
  assert.ok(!loggedText.includes('super-secret-token')); // 토큰은 로그에 절대 남지 않는다
});

test('a google error without errors[] logs error.status, and a non-JSON body logs no reason', async () => {
  resetTokenCache();
  const logged: unknown[][] = [];
  let body = JSON.stringify({ error: { status: 'UNAVAILABLE', message: 'secret' } });
  const fetchFn: typeof fetch = async (url) => {
    if (url.toString().startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    return new Response(body, { status: 503 });
  };
  const storage = makeDriveStorage(env(), fetchFn, (...args: unknown[]) => logged.push(args));

  await assert.rejects(() => storage.ensurePath(['A']));
  body = 'secret plain text';
  await assert.rejects(() => storage.ensurePath(['A']));

  assert.deepEqual(logged, [...Array(3).fill(['drive', 503, 'UNAVAILABLE']), ...Array(3).fill(['drive', 503, '-'])]);
});

test('the logged google reason is capped at 64 characters', async () => {
  resetTokenCache();
  const logged: unknown[][] = [];
  const fetchFn: typeof fetch = async (url) => {
    if (url.toString().startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { errors: [{ reason: 'r'.repeat(200) }] } }), { status: 500 });
  };
  const storage = makeDriveStorage(env(), fetchFn, (...args: unknown[]) => logged.push(args));

  await assert.rejects(() => storage.ensurePath(['A']));

  assert.deepEqual(logged, Array(3).fill(['drive', 500, 'r'.repeat(64)]));
});

test('startUpload logs and throws when the google response has no Location header, without leaking the URL', async () => {
  resetTokenCache();
  const logged: unknown[][] = [];
  const fetchFn: typeof fetch = async (url) => {
    const u = url.toString();
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    return new Response(null, { status: 200 }); // Location 헤더 없음
  };
  const storage = makeDriveStorage(env(), fetchFn, (...args: unknown[]) => logged.push(args));

  await assert.rejects(
    () => storage.startUpload('file1', 10),
    (e: unknown) => e instanceof HttpError && e.status === 500 && e.code === 'internal',
  );

  assert.ok(logged.some((args) => args[0] === 'drive' && args[1] === 'no Location'));
  const loggedText = logged.flat().join(' ');
  assert.ok(!loggedText.includes('upload/drive/v3')); // 업로드 URL은 로그에 남지 않는다 (S8)
});

test('findFile returns null when missing and the stored record when present', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch);

  assert.equal(await storage.findFile('root', 'missing.txt'), null);

  drive.seedFile('f1', 'etc.db', 'root', { md5: 'a'.repeat(32), size: 42 });
  assert.deepEqual(await storage.findFile('root', 'etc.db'), { id: 'f1', md5: 'a'.repeat(32), size: 42, declared: 0, replacements: 0, pending: '', issued: 0 });
});

test('createPlaceholder makes a metadata-only file whose declared size findFile and listTree report', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch);

  const id = await storage.createPlaceholder('root', 'etc.db', 100);

  assert.deepEqual(await storage.findFile('root', 'etc.db'), { id, md5: '', size: 0, declared: 100, replacements: 0, pending: '', issued: 1 });
  assert.deepEqual(await storage.listTree('root'), new Map([['etc.db', { id, md5: '', size: 0, declared: 100, replacements: 0, pending: '', issued: 1 }]]));
  assert.ok(!drive.calls.some((c) => c.url.includes('uploadType=resumable'))); // 아직 업로드 세션은 없다
});

test('setDeclared updates declared, replacements, pending md5 and issued on an existing file', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch);
  drive.seedFile('existing1', 'etc.db', 'root', { content: 'hello' });

  await storage.setDeclared('existing1', 300, 2, 'b'.repeat(32), 3);

  assert.deepEqual(await storage.findFile('root', 'etc.db'), {
    id: 'existing1',
    md5: drive.files.get('existing1')!.md5,
    size: 5,
    declared: 300,
    replacements: 2,
    pending: 'b'.repeat(32),
    issued: 3,
  });
});

test('startUpload opens a resumable session (PATCH) on the given file id', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch);

  drive.seedFile('existing1', 'etc.db', 'root');
  await storage.startUpload('existing1', 100);
  assert.ok(
    drive.calls.some(
      (c) => c.method === 'PATCH' && c.url.includes('uploadType=resumable') && c.url.includes('existing1'),
    ),
  );
});

test('putSmall creates via multipart when the file is new, storing the UTF-8 byte size', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch);
  const content = '안녕하세요'; // UTF-16 length 5, UTF-8 byte length 15 — 둘이 다름을 확인

  await storage.putSmall('root', 'link_md5.txt', content);

  assert.ok(drive.calls.some((c) => c.method === 'POST' && c.url.includes('uploadType=multipart')));
  const stored = [...drive.files.values()].find((f) => f.name === 'link_md5.txt')!;
  assert.equal(stored.parent, 'root');
  assert.equal(stored.content, content);
  assert.equal(stored.size, String(Buffer.byteLength(content, 'utf8')));
  assert.notEqual(Number(stored.size), content.length);
});

test('putSmall PATCHes media when the file already exists', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFile('existing1', 'link_md5.txt', 'root', { content: 'old' });
  const storage = makeDriveStorage(env(), drive.fetch);

  await storage.putSmall('root', 'link_md5.txt', 'new-content');

  assert.ok(drive.calls.some((c) => c.method === 'PATCH' && c.url.includes('uploadType=media')));
  assert.equal(drive.files.get('existing1')?.content, 'new-content');
});

test('copy duplicates a file under a new parent/name', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFile('src1', 'etc.db', 'root', { md5: 'b'.repeat(32), size: 7, content: 'x' });
  const storage = makeDriveStorage(env(), drive.fetch);

  await storage.copy('src1', 'dest', 'etc.db');

  const copied = [...drive.files.values()].find((f) => f.name === 'etc.db' && f.id !== 'src1');
  assert.ok(copied);
  assert.equal(copied?.parent, 'dest');
  assert.equal(copied?.md5, 'b'.repeat(32));
});

test('remove deletes the file', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFile('f1', 'etc.db', 'root');
  const storage = makeDriveStorage(env(), drive.fetch);

  await storage.remove('f1');

  assert.equal(drive.files.has('f1'), false);
});

test('listTree walks nested folders and follows pagination across multiple pages', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.pageSize = 1; // 한 번에 1개씩만 내려줘서 nextPageToken을 실제로 타게 만든다

  const rootId = 'rootF';
  drive.seedFile('f1', 'a.txt', rootId, { content: 'A' });
  drive.seedFolder('subF', 'sub', rootId, '2026-01-01T00:00:00.000Z');
  drive.seedFile('f2', 'b.txt', 'subF', { content: 'B' });
  drive.seedFile('f3', 'c.txt', 'subF', { content: 'C' });

  const storage = makeDriveStorage(env(), drive.fetch);
  const tree = await storage.listTree(rootId);

  assert.deepEqual([...tree.keys()].sort(), ['a.txt', 'sub/b.txt', 'sub/c.txt']);
  assert.equal(tree.get('a.txt')?.id, 'f1');
  assert.equal(tree.get('sub/b.txt')?.id, 'f2');
  assert.equal(tree.get('sub/c.txt')?.id, 'f3');
  // 여러 페이지를 실제로 거쳤는지 — GET 호출이 파일 수보다 많아야 함(페이지당 1개)
  assert.ok(drive.calls.filter((c) => c.method === 'GET').length > 3);
});

test('findFile escapes a parent id containing a single quote so the search q is not broken', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  const weirdParent = "weird'parent";
  const storage = makeDriveStorage(env(), drive.fetch);

  assert.equal(await storage.findFile(weirdParent, 'nonexistent.txt'), null);

  drive.seedFile('f1', 'etc.db', weirdParent, { content: 'x' });
  const found = await storage.findFile(weirdParent, 'etc.db');
  assert.equal(found?.id, 'f1');
});

test('copy and remove encode ids with URL-special characters in the path', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  const weirdId = 'id with space & stuff?';
  drive.seedFile(weirdId, 'etc.db', 'root', { content: 'x' });
  const storage = makeDriveStorage(env(), drive.fetch);

  await storage.copy(weirdId, 'dest', 'etc.db');
  const copied = [...drive.files.values()].find((f) => f.name === 'etc.db' && f.parent === 'dest');
  assert.ok(copied);

  await storage.remove(weirdId);
  assert.equal(drive.files.has(weirdId), false);
});

test('listChildren returns only direct subfolders across pages, removeFolder deletes a folder with its contents', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.pageSize = 1;
  drive.seedFolder('p', 'rst', 'root');
  drive.seedFolder('a', '20261020', 'p');
  drive.seedFolder('b', '20261021', 'p');
  drive.seedFolder('deep', '배준호', 'a');
  drive.seedFile('loose', '20261022', 'p');
  drive.seedFile('inner', 'x.rst', 'deep');
  const storage = makeDriveStorage(env(), drive.fetch);

  assert.deepEqual(await storage.listChildren('p'), [{ id: 'a', name: '20261020' }, { id: 'b', name: '20261021' }]);

  await storage.removeFolder('a');
  assert.deepEqual([...drive.files.keys()].sort(), ['b', 'loose', 'p']);
});

test('rename changes only the name (files.update), keeping the id and parent', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFolder('c', '옛시', 'root');
  const storage = makeDriveStorage(env(), drive.fetch);

  await storage.rename('c', '새시');

  assert.equal(drive.files.get('c')?.name, '새시');
  assert.equal(drive.files.get('c')?.parent, 'root');
  assert.equal(await storage.findPath(['옛시']), null);
  assert.equal(await storage.findPath(['새시']), 'c');
});

test('trash moves a folder to the trash (trashed=true) without deleting it or its contents', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFolder('c', '옛시', 'root');
  drive.seedFile('f', 'a.shp', 'c', { content: 'x' });
  const storage = makeDriveStorage(env(), drive.fetch);

  await storage.trash('c');

  assert.equal(drive.files.get('c')?.trashed, true); // 30일 안에 Drive에서 복구 가능
  assert.ok(drive.files.has('f'));
  assert.equal(await storage.findPath(['옛시']), null);
  assert.equal(drive.calls.filter((c) => c.method === 'DELETE').length, 0);
});

// ---- 14차: 시스템 폴더 — 옮겨 가는 X마다 시스템/X → 옛 X → (만들 때) 시스템/X ----
import { ROOT, SYSTEM_DIR, SYSTEM_MOVED, boundaryDir, installerDir, networkKsaDir, rstDir } from '../paths.ts';

const FOLDER_MIME = 'application/vnd.google-apps.folder';
function pathOfId(drive: FakeDrive, id: string): string {
  const names: string[] = [];
  for (let f = drive.files.get(id); f; f = drive.files.get(f.parent)) names.unshift(f.name);
  return names.join('/');
}
// layout: 'old' = ROOT/X, 'new' = ROOT/시스템/X, 'both' = 둘 다(시스템 쪽이 이긴다)
function seedLayout(drive: FakeDrive, x: string, layout: 'old' | 'new' | 'both'): void {
  drive.seedFolder('r', ROOT, 'root');
  if (layout !== 'new') drive.seedFolder('old', x, 'r');
  if (layout !== 'old') {
    drive.seedFolder('sys', SYSTEM_DIR, 'r');
    drive.seedFolder('new', x, 'sys');
  }
}

for (const x of SYSTEM_MOVED) {
  for (const [layout, want] of [['old', 'old'], ['new', 'new'], ['both', 'new']] as const) {
    test(`system folders: ${x} in layout ${layout} → reads and writes use the ${want} place`, async () => {
      resetTokenCache();
      const drive = new FakeDrive();
      seedLayout(drive, x, layout);
      const storage = makeDriveStorage(env(), drive.fetch);
      const before = drive.files.size;
      assert.equal(await storage.findPath([ROOT, x]), want);
      assert.equal(await storage.findPath([ROOT, x, 'a']), null);
      assert.equal(drive.files.size, before); // 읽기는 아무것도 안 만든다
      const deep = (await storage.ensurePath([ROOT, x, 'a', 'b']))!;
      assert.equal(pathOfId(drive, deep), want === 'new' ? `${ROOT}/${SYSTEM_DIR}/${x}/a/b` : `${ROOT}/${x}/a/b`);
      assert.equal(await storage.findPath([ROOT, x, 'a', 'b']), deep);
      // 옛 자리에 있는 동안 시스템 밑에 빈 X가 새로 생기지 않는다(데이터가 둘로 쪼개지지 않게)
      const sysX = [...drive.files.values()].filter((f) => f.name === x && f.mimeType === FOLDER_MIME);
      assert.equal(sysX.length, layout === 'both' ? 2 : 1);
      // 쓰기 뒤엔 옛 배치라도 앱이 만든 시스템 폴더가 하나 있다(drive.file — 사람은 거기로 끌어다 넣기만)
      assert.equal([...drive.files.values()].filter((f) => f.name === SYSTEM_DIR && f.parent === 'r').length, 1);
    });
  }
}

test('system folders: a fresh Drive creates every moved folder under 시스템, 조사DB·ETC stay at the root', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch);
  assert.equal(await storage.findPath(rstDir('20261102', '김')), null);
  const made: string[] = [];
  for (const p of [rstDir('20261102', '김'), boundaryDir('리야드'), networkKsaDir('리야드'), installerDir(),
    [ROOT, '결과', '20261102', '리야드'], [ROOT, '조사DB', '20261102'], [ROOT, 'ETC']]) made.push(await storage.ensurePath(p));
  assert.deepEqual(made.map((id) => pathOfId(drive, id)), [
    `${ROOT}/${SYSTEM_DIR}/계산용/rst/20261102/김`,
    `${ROOT}/${SYSTEM_DIR}/조사구역_바운더리/리야드`,
    `${ROOT}/${SYSTEM_DIR}/네트워크_링크/리야드/KSA`,
    `${ROOT}/${SYSTEM_DIR}/설치`,
    `${ROOT}/${SYSTEM_DIR}/결과/20261102/리야드`,
    `${ROOT}/조사DB/20261102`,
    `${ROOT}/ETC`,
  ]);
  const names = [...drive.files.values()].map((f) => pathOfId(drive, f.id));
  assert.equal(names.filter((p) => p === ROOT || p === `${ROOT}/${SYSTEM_DIR}`).length, 2); // ROOT·시스템은 한 번씩
});

test('system folders: a move between requests is seen by the next storage (cache is per request only)', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  seedLayout(drive, '설치', 'old');
  assert.equal(await makeDriveStorage(env(), drive.fetch).findPath(installerDir()), 'old');
  drive.seedFolder('sys', SYSTEM_DIR, 'r');
  drive.files.get('old')!.parent = 'sys'; // 사람이 Drive에서 끌어다 옮김
  const next = makeDriveStorage(env(), drive.fetch);
  assert.equal(await next.findPath(installerDir()), 'old');
  assert.equal(pathOfId(drive, (await next.ensurePath([...installerDir(), 'x']))!), `${ROOT}/${SYSTEM_DIR}/설치/x`);
});

test('system folders: concurrent writes to the same new folder create 시스템/X once', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFolder('r', ROOT, 'root');
  drive.seedFolder('sys', SYSTEM_DIR, 'r');
  const storage = makeDriveStorage(env(), drive.fetch);
  const [a, b] = await Promise.all([storage.ensurePath(rstDir('20261102', '김')), storage.ensurePath(rstDir('20261102', '이'))]);
  assert.notEqual(a, b);
  assert.equal([...drive.files.values()].filter((f) => f.name === '계산용').length, 1);
});

// ---- 14차 fix 1 (F1a): 시스템이 여럿이거나 사람이 만든(앱에 안 보이는) 시스템으로 옮긴 경우에도 같은 X를 찾는다 ----
test('system folders: with two 시스템, the one that contains X wins — no empty X is created in the oldest', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFolder('r', ROOT, 'root');
  drive.seedFolder('sys1', SYSTEM_DIR, 'r', '2026-01-01T00:00:00Z');
  drive.seedFolder('sys2', SYSTEM_DIR, 'r', '2026-01-02T00:00:00Z');
  drive.seedFolder('calc', '계산용', 'sys2');
  const storage = makeDriveStorage(env(), drive.fetch);
  assert.equal(await storage.findPath([ROOT, '계산용']), 'calc');
  const ids: string[] = [];
  for (let f = drive.files.get(await storage.ensurePath(rstDir('20261102', '김'))); f; f = drive.files.get(f.parent)) ids.push(f.id);
  assert.ok(ids.includes('calc') && ids.includes('sys2'));
  assert.equal([...drive.files.values()].filter((f) => f.name === '계산용').length, 1);
});

test('system folders: X dragged into a 시스템 the app cannot see (made by hand) is still found by name — not re-created', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFolder('r', ROOT, 'root');
  drive.seedFolder('inst', '설치', 'hand-made-sys'); // 부모(사람이 만든 시스템)는 drive.file이라 앱 목록에 없다
  const storage = makeDriveStorage(env(), drive.fetch);
  assert.equal(await storage.findPath(installerDir()), 'inst');
  assert.equal(drive.files.get((await storage.ensurePath([...installerDir(), 'x']))!)!.parent, 'inst');
  assert.equal([...drive.files.values()].filter((f) => f.name === '설치').length, 1);
});

test('findFolders: every visible folder of that name (oldest first), optionally only under some parents', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFolder('a', '시스템', 'p1', '2026-01-02T00:00:00Z');
  drive.seedFolder('b', '시스템', 'p2', '2026-01-01T00:00:00Z');
  drive.seedFolder('c', '시스템', 'p3', '2026-01-03T00:00:00Z');
  const storage = makeDriveStorage(env(), drive.fetch);
  assert.deepEqual(await storage.findFolders('시스템'), ['b', 'a', 'c']);
  assert.deepEqual(await storage.findFolders('시스템', ['p1', 'p3']), ['a', 'c']);
  assert.deepEqual(await storage.findFolders('시스템', []), []);
});

// ---- 14차 fix 2 (N1): 이름 검색은 '최상위로 볼 수 있는' 후보만 — 앱 자기 트리 안의 같은 이름(예: 도시 '설치')은 버린다 ----
test('system folders: a city folder named 설치 is not taken for the installer folder', async () => {
  resetTokenCache();
  const drive = new FakeDrive();
  drive.seedFolder('r', ROOT, 'root');
  drive.seedFolder('sys', SYSTEM_DIR, 'r');
  drive.seedFolder('bnd', '조사구역_바운더리', 'sys');
  drive.seedFolder('city', '설치', 'bnd');
  const storage = makeDriveStorage(env(), drive.fetch);
  assert.equal(await storage.findPath(installerDir()), null);
  const made = await storage.ensurePath(installerDir());
  assert.notEqual(made, 'city');
  assert.equal(drive.files.get(made)!.parent, 'sys');
  assert.equal(await storage.findPath(boundaryDir('설치')), 'city'); // 도시는 그대로
});

// ---- 14차 fix 3 (N5): 부모 없는 후보·403 appNotAuthorizedToFile도 '앱에 안 보이는 부모' → 받는다. 다른 오류는 그대로 오류 ----
test('system folders: a candidate without parents, or whose parent answers 403 appNotAuthorizedToFile, is accepted', async () => {
  for (const kind of ['noParents', 'notAuthorized'] as const) {
    resetTokenCache();
    const drive = new FakeDrive();
    drive.seedFolder('r', ROOT, 'root');
    drive.seedFolder('hand', SYSTEM_DIR, 'r');
    drive.seedFolder('inst', '설치', 'hand');
    if (kind === 'noParents') drive.noParents.add('inst');
    else drive.metaErrors.set('hand', { status: 403, reason: 'appNotAuthorizedToFile' });
    drive.files.get('hand')!.name = '사람이 만든 시스템'; // 이름으로 시스템에 안 걸리게 — 앱이 시스템으로 못 알아보는 부모
    const storage = makeDriveStorage(env(), drive.fetch, () => {});
    assert.equal(await storage.findPath(installerDir()), 'inst', kind);
  }
});

test('system folders: other errors from the parent check (403 other reason, 500) stay errors', async () => {
  for (const [status, reason] of [[403, 'insufficientFilePermissions'], [500, 'backendError'], [429, 'rateLimitExceeded']] as const) {
    resetTokenCache();
    const drive = new FakeDrive();
    drive.seedFolder('r', ROOT, 'root');
    drive.seedFolder('other', '어딘가', 'r');
    drive.seedFolder('inst', '설치', 'other');
    drive.metaErrors.set('other', { status, reason });
    const storage = makeDriveStorage(env(), drive.fetch, () => {});
    await assert.rejects(() => storage.findPath(installerDir()), (e: unknown) => e instanceof HttpError && e.status === 500, `${status}`);
  }
});

const u16 = (s: string, be = false) => {
  const b = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    b[2 * i + (be ? 1 : 0)] = c & 255;
    b[2 * i + (be ? 0 : 1)] = c >> 8;
  }
  return b;
};
const cat = (...parts: (Uint8Array | number[])[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
const utf8 = (s: string) => new TextEncoder().encode(s);
// 54차 decodeTxt: BOM·BOM 없는 UTF-16·UTF-8·깨진 바이트(Windows-1256 아랍어 등)
test('decodeTxt: BOM 셋, NUL 자리로 UTF-16, 나머지는 UTF-8(깨지면 not-utf-8)', () => {
  const s = '[Polygon]\r\n24.1 46.2\r\n';
  const le = u16(s);
  const be = u16(s, true);
  const cases: [Uint8Array, string, string][] = [
    [utf8(s), s, 'utf-8'],
    [cat([0xef, 0xbb, 0xbf], utf8(s)), s, 'utf-8-bom'],
    [cat([0xff, 0xfe], le), s, 'utf-16le'],
    [cat([0xfe, 0xff], be), s, 'utf-16be'],
    [le, s, 'utf-16le'],
    [be, s, 'utf-16be'],
    [new Uint8Array(0), '', 'utf-8'],
  ];
  for (const [b, text, enc] of cases) assert.deepEqual(decodeTxt(b), { text, encoding: enc }, enc);
  const arabic = decodeTxt(Uint8Array.from([0xc7, 0xe1, 0xd1, 0xed, 0xc7, 0xd6, 0x0d, 0x0a])); // "الرياض" Windows-1256
  assert.equal(arabic.encoding, 'not-utf-8');
  assert.ok(arabic.text.includes('\uFFFD'));
});
