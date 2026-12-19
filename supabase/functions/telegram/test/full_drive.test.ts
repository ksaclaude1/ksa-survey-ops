// 12-19 비서 전체 권한 Drive: 찾기(drive_find) + 휴지통·옮기기·이름 바꾸기(drive_change, 되돌리기 포함). FakeDrive 위에서만.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDriveStorage, type Storage } from '../../upload-session/drive.ts';
import { resetTokenCache } from '../../upload-session/google_token.ts';
import { HttpError } from '../../upload-session/errors.ts';
import { env } from '../../upload-session/test/helpers.ts';
import { ROOT } from '../../upload-session/paths.ts';
import { FakeDrive } from '../../upload-session/test/fake_drive.ts';
import type { BotUser } from '../handler.ts';
import { PartialFailure, type Change } from '../full/confirm.ts';
import { driveFind, driveKind } from '../full/drive.ts';

const admin = { name: '배준호' } as BotUser;
const isBad = (e: unknown) => e instanceof HttpError && e.code === 'bad_request' && /[가-힣]/.test(e.detail ?? '');

async function rig() {
  resetTokenCache();
  const drive = new FakeDrive();
  const storage = makeDriveStorage(env(), drive.fetch);
  const dayA = await storage.ensurePath([ROOT, '조사DB', '20261218', '김조사']);
  const dayB = await storage.ensurePath([ROOT, '조사DB', '20261219']);
  drive.seedFile('f1', 'a.txt', dayA, { content: 'abc' });
  drive.seedFile('f2', 'b.txt', dayA, { content: 'defgh' });
  drive.seedFile('f3', 'c.txt', dayB, { content: 'x' });
  return { drive, storage, dayA, dayB };
}
const asChange = (p: { kind: string; detail: Record<string, unknown> }, kind?: string): Change =>
  ({ id: 1, kind: (kind ?? p.kind) as Change['kind'], who: '배준호', tg: '1', chat: 1, detail: p.detail, preview: {} });
const deletes = (d: FakeDrive) => d.calls.filter((c) => c.method === 'DELETE').length;
const patches = (d: FakeDrive) => d.calls.filter((c) => c.method === 'PATCH').length;

test('drive_find: 경로·이름·날짜로 찾고 폴더면 파일 수·크기', async () => {
  const { storage, dayA } = await rig();
  const byPath = await driveFind(storage, { path: '조사DB/20261218' });
  assert.equal(byPath.length, 1);
  assert.equal(byPath[0].folder, true);
  assert.equal(byPath[0].files, 2);
  assert.equal(byPath[0].size, 8);
  assert.match(byPath[0].path, /조사DB\/20261218$/);

  const byName = await driveFind(storage, { name: 'b.txt' });
  assert.equal(byName.length, 1);
  assert.equal(byName[0].id, 'f2');
  assert.equal(byName[0].folder, false);
  assert.equal(byName[0].size, 5);
  assert.match(byName[0].path, /조사DB\/20261218\/김조사\/b\.txt$/);

  const byDay = await driveFind(storage, { day: '20261219' });
  assert.deepEqual(byDay.map((i) => i.path.split('/').pop()), ['20261219']);
  assert.equal(byDay[0].files, 1);
  assert.deepEqual(await driveFind(storage, { path: '없는/경로' }), []);
  assert.ok(dayA);
});

test('drive_find: path + name·day = 그 폴더 밑에서만(시스템으로 옮겨 간 폴더도)', async () => {
  const { drive, storage } = await rig();
  const moved = await storage.ensurePath([ROOT, '결과', '20261218']); // SYSTEM_MOVED → 시스템/결과/20261218
  drive.seedFile('g1', 'a.txt', moved, { content: 'zz' });
  const a = await driveFind(storage, { path: '조사DB', name: 'a.txt' });
  assert.deepEqual(a.map((i) => i.id), ['f1']); // 결과 밑의 a.txt(g1)는 제외
  const b = await driveFind(storage, { path: `${ROOT}/결과`, name: 'a.txt' });
  assert.deepEqual(b.map((i) => i.id), ['g1']);
  const c = await driveFind(storage, { path: '조사DB/20261218', day: '김조사' });
  assert.deepEqual(c.map((i) => i.id), [(await storage.findPath([ROOT, '조사DB', '20261218', '김조사']))!]);
  assert.deepEqual(await driveFind(storage, { path: '없는경로', name: 'a.txt' }), []);
});

test('parentless 항목도 실행된다(409 안 남)', async () => {
  const { drive, storage, dayA } = await rig();
  drive.seedFile('f9', 'p.txt', dayA, { content: 'p' });
  drive.noParents.add('f9');
  const ops = driveKind(storage);
  const p = await ops.preview(admin, { op: 'trash', ids: ['f9'], reason: 'r' });
  await ops.execute(admin, asChange(p));
  assert.equal(drive.files.get('f9')!.trashed, true);
});

test("drive_find: 따옴표 이름·입력 없음·글자 아님", async () => {
  const { storage, dayA } = await rig();
  const sp = (storage as Storage);
  await sp.putSmall(dayA, "오'길동(2).txt", 'q');
  const r = await driveFind(storage, { name: "오'길동(2)" });
  assert.equal(r.length, 1);
  await assert.rejects(driveFind(storage, {}), isBad);
  await assert.rejects(driveFind(storage, { name: 5 as unknown as string }), isBad);
});

test('trash 미리보기는 아무것도 안 바꾸고, 실행은 휴지통(영구 삭제 호출 0번)', async () => {
  const { drive, storage } = await rig();
  const ops = driveKind(storage);
  const p = await ops.preview(admin, { op: 'trash', ids: ['f1', 'f2'], reason: '잘못 올라감' });
  assert.equal(p.kind, 'drive');
  assert.equal(p.undoable, true);
  assert.match(p.text, /휴지통/);
  assert.match(p.text, /a\.txt/);
  assert.equal(patches(drive), 0, '미리보기는 바꾸지 않는다');
  assert.equal(drive.files.get('f1')!.trashed, false);

  const out = await ops.execute(admin, asChange(p));
  assert.match(out, /2/);
  assert.equal(drive.files.get('f1')!.trashed, true);
  assert.equal(drive.files.get('f2')!.trashed, true);
  assert.equal(deletes(drive), 0);
});

test('12-19 최종 리뷰 M4: 모델이 준 reason은 200자까지만(요약·기록)', async () => {
  const { storage } = await rig();
  const p = await driveKind(storage).preview(admin, { op: 'trash', ids: ['f1'], reason: '이'.repeat(1000) });
  assert.equal(String(p.detail.reason).length, 200);
  assert.ok(p.summary.length < 260, String(p.summary.length));
});

test('되돌리기 = untrash·원위치·원이름', async () => {
  const { drive, storage, dayA, dayB } = await rig();
  const ops = driveKind(storage);
  const run = async (input: Record<string, unknown>) => {
    const p = await ops.preview(admin, input);
    await ops.execute(admin, asChange(p));
    return p;
  };
  const undo = async (orig: { kind: string; detail: Record<string, unknown> }) => {
    const u = await ops.undo!(admin, { ...asChange(orig), id: 5 });
    assert.equal(u.kind, 'undo');
    assert.equal(u.detail.target, 5);
    assert.equal(u.undoable, false);
    await ops.execute(admin, asChange(u, 'undo'));
  };

  const t = await run({ op: 'trash', ids: ['f1'], reason: 'r' });
  assert.equal(drive.files.get('f1')!.trashed, true);
  await undo(t);
  assert.equal(drive.files.get('f1')!.trashed, false);

  const m = await run({ op: 'move', ids: ['f1', 'f2'], to: dayB, reason: 'r' });
  assert.equal(drive.files.get('f1')!.parent, dayB);
  assert.equal(drive.files.get('f2')!.parent, dayB);
  await undo(m);
  assert.equal(drive.files.get('f1')!.parent, dayA);
  assert.equal(drive.files.get('f2')!.parent, dayA);

  const r = await run({ op: 'rename', ids: ['f1'], name: '새이름.txt', reason: 'r' });
  assert.equal(drive.files.get('f1')!.name, '새이름.txt');
  await undo(r);
  assert.equal(drive.files.get('f1')!.name, 'a.txt');

  const u = await run({ op: 'trash', ids: ['f3'], reason: 'r' });
  const un = await run({ op: 'untrash', ids: ['f3'], reason: 'r' }); // 되살리기도 되돌릴 수 있다(다시 휴지통)
  assert.equal(drive.files.get('f3')!.trashed, false);
  await undo(un);
  assert.equal(drive.files.get('f3')!.trashed, true);
  assert.ok(u);
  assert.equal(deletes(drive), 0);
});

test('중간 실패면 앞의 것 되돌림', async () => {
  const { drive, storage } = await rig();
  let n = 0;
  const flaky = { ...storage, trash: async (id: string) => { if (++n === 2) throw new HttpError(503, 'upstream_busy', 'drive'); return storage.trash(id); } } as Storage;
  const ops = driveKind(flaky);
  const p = await ops.preview(admin, { op: 'trash', ids: ['f1', 'f2', 'f3'], reason: 'r' });
  await assert.rejects(ops.execute(admin, asChange(p)), (e: unknown) =>
    e instanceof PartialFailure && /2번째/.test(e.text) && /503/.test(e.text) && /앞의 1개 되돌림/.test(e.text) && /남은 1개/.test(e.text));
  assert.equal(drive.files.get('f1')!.trashed, false, '앞의 것 되돌림');
  assert.equal(drive.files.get('f2')!.trashed, false);
  assert.equal(drive.files.get('f3')!.trashed, false);
  assert.equal(deletes(drive), 0);
});

test('되돌림까지 실패하면 못 되돌린 개수를 알린다', async () => {
  const { storage } = await rig();
  let n = 0;
  const bad = { ...storage, trash: async (id: string) => { if (++n === 2) throw new HttpError(503, 'upstream_busy'); return storage.trash(id); },
    untrash: async () => { throw new HttpError(503, 'upstream_busy'); } } as Storage;
  const ops = driveKind(bad);
  const p = await ops.preview(admin, { op: 'trash', ids: ['f1', 'f2'], reason: 'r' });
  await assert.rejects(ops.execute(admin, asChange(p)), (e: unknown) => e instanceof PartialFailure && /되돌리지 못/.test(e.text) && /1개/.test(e.text));
});

test('미리보기 뒤 Drive가 바뀌었으면 아무것도 안 바꾸고 거절', async () => {
  const { drive, storage } = await rig();
  const ops = driveKind(storage);
  const p = await ops.preview(admin, { op: 'rename', ids: ['f1'], name: 'z.txt', reason: 'r' });
  drive.files.get('f1')!.name = '누가바꿈.txt';
  await assert.rejects(ops.execute(admin, asChange(p)), (e: unknown) => e instanceof HttpError && /[가-힣]/.test(e.detail ?? ''));
  assert.equal(drive.files.get('f1')!.name, '누가바꿈.txt');
});

test('ids가 배열 아님·없는 id·잘못된 입력 → 모델에게 오류', async () => {
  const { drive, storage, dayB } = await rig();
  const ops = driveKind(storage);
  const bad = (input: Record<string, unknown>) => assert.rejects(ops.preview(admin, input), isBad);
  await bad({ op: 'trash', ids: 'f1', reason: 'r' });
  await bad({ op: 'trash', ids: [], reason: 'r' });
  await bad({ op: 'trash', ids: [1], reason: 'r' });
  await bad({ op: 'trash', ids: ['없는id'], reason: 'r' });
  await bad({ op: 'remove', ids: ['f1'], reason: 'r' });
  await bad({ op: 'trash', ids: ['f1'] });
  await bad({ op: 'untrash', ids: ['f1'], reason: 'r' }); // 휴지통에 없음
  await bad({ op: 'move', ids: ['f1'], reason: 'r' }); // to 없음
  await bad({ op: 'move', ids: ['f1'], to: '없는폴더', reason: 'r' });
  await bad({ op: 'move', ids: ['f1'], to: 'f2', reason: 'r' }); // 폴더 아님
  await bad({ op: 'rename', ids: ['f1', 'f2'], name: 'x', reason: 'r' }); // 이름 바꾸기는 하나씩
  await bad({ op: 'rename', ids: ['f1'], name: ' ', reason: 'r' });
  await bad({ op: 'rename', ids: ['f1'], name: 'a/b', reason: 'r' });
  drive.files.get('f3')!.trashed = true;
  await bad({ op: 'trash', ids: ['f3'], reason: 'r' }); // 이미 휴지통
  await bad({ op: 'trash', ids: Array.from({ length: 21 }, (_, i) => `x${i}`), reason: 'r' });
  assert.ok(dayB);
  assert.equal(patches(drive), 0);
});
