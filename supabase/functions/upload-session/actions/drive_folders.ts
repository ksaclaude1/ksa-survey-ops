// 14차: [설정] → Drive 폴더 (관리자만). 옮겨 가는 다섯 폴더가 지금 어디 있는지(시스템 안 / 예전 자리 / 다른 곳 / 없음)와
// 같은 이름이 여럿인지 보여 주고, [시스템 폴더 만들기]로 시스템을 앱이 한 번 만든다(drive.file — 사람이 만든 건 앱에 안 보임).
// 옮긴 뒤 확인도 이 화면으로 한다. 찾는 순서는 drive.ts top()과 같다.
import type { Db } from '../db.ts';
import type { Storage } from '../drive.ts';
import { HttpError } from '../errors.ts';
import { ROOT, SYSTEM_DIR, SYSTEM_MOVED } from '../paths.ts';

export type FolderPlace = 'system' | 'old' | 'elsewhere' | 'none';
export type DriveFolders = { root: boolean; systems: number; folders: { name: string; place: FolderPlace; count: number }[] };

async function requireAdmin(db: Db, actor: string): Promise<void> {
  const me = await db.rpc<{ is_admin?: boolean }>('app_me', { p_actor: actor });
  if (me?.is_admin !== true) throw new HttpError(403, 'forbidden');
}

async function status(storage: Storage): Promise<DriveFolders> {
  const root = (await storage.findFolders(ROOT, ['root']))[0];
  if (!root) return { root: false, systems: 0, folders: SYSTEM_MOVED.map((name) => ({ name, place: 'none', count: 0 })) };
  const systems = await storage.findFolders(SYSTEM_DIR, [root]);
  const folders = await Promise.all(
    SYSTEM_MOVED.map(async (name) => {
      const [inSys, atRoot, all] = await Promise.all([storage.findFolders(name, systems), storage.findFolders(name, [root]), storage.topCandidates(name, root, systems)]);
      const place: FolderPlace = inSys.length ? 'system' : atRoot.length ? 'old' : all.length ? 'elsewhere' : 'none';
      return { name, place, count: all.length };
    }),
  );
  return { root: true, systems: systems.length, folders };
}

export async function driveFolders(storage: Storage, db: Db, actor: string): Promise<DriveFolders> {
  await requireAdmin(db, actor);
  return status(storage);
}

/** 시스템이 없을 때만 만든다(있으면 그대로 — ensurePath). 결과는 바뀐 상태. */
export async function driveFoldersMakeSystem(storage: Storage, db: Db, actor: string): Promise<DriveFolders> {
  await requireAdmin(db, actor);
  // KSA_조사관리가 안 보이면(다른 계정·클라이언트) 만들지 않는다 — 내 드라이브에 빈 KSA_조사관리가 또 생기지 않게(리뷰 N2)
  if (!(await storage.findFolders(ROOT, ['root'])).length) throw new HttpError(409, 'no_root');
  await storage.ensurePath([ROOT, SYSTEM_DIR]);
  return status(storage);
}
