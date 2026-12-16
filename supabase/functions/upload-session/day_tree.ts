// 그날 한 조사자의 업로드 전체를 rel 키로 읽는다 — 조사DB 폴더 트리 + 계산용 rst 폴더 트리(키 앞에 'rst/').
// sessions·complete 둘 다 이것 하나로 읽어, 상한·교체·누락 검사가 폴더가 둘로 나뉜 걸 모른 채 rel 기준 그대로 동작한다.
// 없는 폴더는 빈 것으로 본다(읽기에선 폴더를 만들지 않는다).
import type { DriveFile, Storage } from './drive.ts';
import { dbDir, rstDir } from './paths.ts';

export async function readDayTree(storage: Storage, day: string, name: string): Promise<Map<string, DriveFile>> {
  const [dbId, rstId] = await Promise.all([storage.findPath(dbDir(day, name)), storage.findPath(rstDir(day, name))]);
  const tree = dbId ? await storage.listTree(dbId) : new Map<string, DriveFile>();
  // 조사DB를 먼저 넣는다 — 이 변경 전에 조사DB/…/rst/에 올라간 파일이 있으면 그것이 이긴다(foldTree는 먼저 온 것을 남긴다).
  // 그래야 이미 올라간 rst를 다시 받거나 두 벌로 만들지 않는다.
  if (rstId) {
    for (const [rel, f] of await storage.listTree(rstId)) if (!tree.has(`rst/${rel}`)) tree.set(`rst/${rel}`, f);
  }
  return tree;
}
