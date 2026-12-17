// complete 액션: Drive 실물(size+md5)을 manifest와 전부 대조해, 누락 0일 때만 완료 처리한다.
import { foldTree, type DriveFile, type Storage } from '../drive.ts';
import { asObject, type Rules, type UploadFile, validateDay, validateFiles, MD5_RE } from '../validate.ts';
import { HttpError } from '../errors.ts';
import { dbDir, etcDir, etcName } from '../paths.ts';
import { readDayTree } from '../day_tree.ts';
import type { Db } from '../db.ts';

export type CompletedSummary = { files: number; bytes: number; skipped: boolean; rst_files: number };
export type CompletedHook = (name: string, day: string, summary: CompletedSummary) => Promise<void>;

// 완료를 그날 제출 상태로 기록한다(app_record_upload). 실패하면 던진다 → complete가 500 → exe가 complete를 다시
// 부른다(Drive 쪽은 멱등). 그래서 exe가 성공을 보는 건 DB 행까지 써졌을 때뿐이다. Plan 4의 텔레그램도 여기에 붙는다.
// after(그날 'YYYY-MM-DD') = 기록 뒤 계산 요청(compute.ts afterSubmission) — 던지지 않는 함수만 넘긴다(업로드 누락 0).
export function onCompleted(db: Db, after: (day: string) => Promise<void> = async () => {}): CompletedHook {
  return async (name, day, summary) => {
    const isoDay = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`; // 'YYYYMMDD' → date
    await db.rpc('app_record_upload', {
      p_name: name,
      p_day: isoDay,
      p_skipped: summary.skipped,
      p_rst_files: summary.rst_files,
    });
    await after(isoDay);
  };
}

// 훅 없이 부르는 단위 테스트용 기본값. handler는 항상 onCompleted(db)를 넘긴다.
const noHook: CompletedHook = async () => {};

function manifestJson(
  day: string,
  surveyor: string,
  files: UploadFile[],
  linkMd5: string | null,
  skipped: boolean,
  now: Date,
): string {
  return JSON.stringify({ day, surveyor, files, link_md5: linkMd5, skipped, completed_at: now.toISOString() });
}

// 그날 폴더(tree)의 _manifest.json이 실제 업로드 완료(skipped:false)를 기록하고 있는가. 깨진 manifest는 완료가 아니다.
export async function isCompleted(storage: Storage, tree: Map<string, DriveFile>): Promise<boolean> {
  const manifestEntry = tree.get('_manifest.json');
  if (!manifestEntry) return false;

  const text = await storage.getText(manifestEntry.id);
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return false;
  }
  return manifest !== null && typeof manifest === 'object' && (manifest as Record<string, unknown>).skipped === false;
}

// skipped 요청이 이미 실물이 올라간(또는 실제로 완료된) 날을 덮어쓰지 않게 막는다(계산용 rst 포함). 사람이 봐야 하는 충돌이므로 400.
async function assertNotAlreadyUploaded(storage: Storage, day: string, name: string): Promise<void> {
  const tree = await readDayTree(storage, day, name);
  const others = [...tree.keys()].filter((rel) => rel !== '_manifest.json');
  if (others.length > 0 || (await isCompleted(storage, tree))) throw new HttpError(400, 'already_uploaded');
}

export async function complete(
  storage: Storage,
  rules: Rules,
  name: string,
  body: unknown,
  now: Date,
  hook: CompletedHook = noHook,
  cityMd5: (day: string) => Promise<string | null> = async () => null,
  // 12-17: GPSLog(없으면 rst) 좌표로 그날 도시(upload_city)를 정한다 — 도시 md5를 읽기 전에. 실패해도 업로드는 그대로.
  detect: (day: string, tree: Map<string, DriveFile>) => Promise<unknown> = async () => null,
): Promise<{ missing: string[]; drive_only?: string[] }> {
  const req = asObject(body);
  const { day, files: rawFiles, skipped: rawSkipped, link_md5: rawLinkMd5, edit: rawEdit } = req;

  validateDay(day as string, now);
  const dayValue = day as string;
  const files = validateFiles(rawFiles, rules, dayValue);
  if (rawSkipped !== undefined && typeof rawSkipped !== 'boolean') throw new HttpError(400, 'bad_request');
  // 97차(11-12 우스만·맹수영·말릭1 400): exe는 _link.dat이 없으면 link_md5=None → JSON null을 보낸다(없음 보고도 늘 null). 없음과 같게 받는다.
  if (rawLinkMd5 !== undefined && rawLinkMd5 !== null && typeof rawLinkMd5 !== 'string') throw new HttpError(400, 'bad_request');
  if (rawEdit !== undefined && typeof rawEdit !== 'boolean') throw new HttpError(400, 'bad_request');

  const skipped = rawSkipped === true;
  if (skipped && files.length > 0) throw new HttpError(400, 'bad_request');
  // 안 올렸다면서 목록이 비어 있는 것도 아니면(= skipped가 아닌데 files가 빈 배열) 안 된다 —
  // exe의 스테이징 버그가 빈 목록을 "완료"로 둔갑시키는 걸 막는다(#1 anti-goal).
  if (!skipped && files.length === 0) throw new HttpError(400, 'bad_request');
  const exeMd5 = typeof rawLinkMd5 === 'string' && MD5_RE.test(rawLinkMd5) ? rawLinkMd5 : null;

  const dbDirId = await storage.ensurePath(dbDir(dayValue, name));

  if (skipped) {
    await assertNotAlreadyUploaded(storage, dayValue, name);
    await storage.putSmall(dbDirId, '_manifest.json', manifestJson(dayValue, name, [], exeMd5, true, now));
    await hook(name, dayValue, { files: 0, bytes: 0, skipped: true, rst_files: 0 });
    return { missing: [] };
  }

  // 소문자 키로 대조한다 — sessions가 대소문자만 다른 rel을 같은 파일로 올리므로 (foldTree). rst/…는 계산용 폴더에서 읽힌다.
  const rawTree = await readDayTree(storage, dayValue, name);
  const tree = foldTree(rawTree);
  const missing: string[] = [];
  for (const f of files) {
    const actual = tree.get(f.rel.toLowerCase());
    if (!actual || actual.size !== f.size || actual.md5 !== f.md5) missing.push(f.rel);
  }
  if (missing.length > 0) return { missing };
  await detect(dayValue, rawTree).catch(() => null);
  // 97차(사용자 "_link.dat은 도시 만들 때 올리니까 그것만 사용해"): 도시 탭에서 고른 도시의 도로망 md5가 있으면 그것, 없으면 exe 값(옛 방식).
  const picked = await cityMd5(dayValue);
  const linkMd5 = picked !== null && MD5_RE.test(picked) ? picked : exeMd5;

  // 완료 표시(_manifest.json)는 그 표시가 참인 일이 끝난 뒤에 쓴다: ETC 복사 → link_md5.txt → _manifest.json → hook.
  // 중간에 실패(예: quota)하면 여기서 멈추고, 표시는 남지 않는다.
  const etcEntry = files.find((f) => f.rel.toLowerCase() === 'db/etc.db');
  if (etcEntry) {
    const driveEtc = tree.get('db/etc.db')!;
    // 공용 ETC 폴더에서 이 조사자 이름의 파일만 찾고 바꾼다 — 다른 조사자 파일은 건드리지 않는다.
    const etcDirId = await storage.ensurePath(etcDir(dayValue));
    const fileName = etcName(dayValue, name);
    const existingEtc = await storage.findFile(etcDirId, fileName);
    if (!existingEtc || existingEtc.md5 !== driveEtc.md5) {
      if (existingEtc) await storage.remove(existingEtc.id);
      await storage.copy(driveEtc.id, etcDirId, fileName);
    }
  }

  if (linkMd5) {
    await storage.putSmall(dbDirId, 'link_md5.txt', `${linkMd5}\n`);
  }
  // 97차(Codex): 그날 도시도 exe 값도 없으면 앞 완료가 남긴 link_md5.txt를 그대로 둔다 — 지우면 그 사람이 계산에서 빠진다.

  await storage.putSmall(dbDirId, '_manifest.json', manifestJson(dayValue, name, files, linkMd5, false, now));

  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  const rstFiles = files.filter((f) => f.rel.startsWith('rst/')).length; // 첫 칸(kind)은 validateRel이 정확히 'rst'만 받는다
  await hook(name, dayValue, { files: files.length, bytes, skipped: false, rst_files: rstFiles });
  if (rawEdit !== true) return { missing: [] };
  // [조사DB 수정]: 새 목록에 없는데 Drive에 남아 있는 파일 — 지우지 않고 알려만 준다(exe가 'Drive에만 있는 파일 n개').
  const wanted = new Set(files.map((f) => f.rel.toLowerCase()));
  // 내용 없는 자리표시(버려진 업로드 주소가 남긴 빈 파일)는 세지 않는다.
  const driveOnly = [...rawTree]
    .filter(([rel, f]) => f.md5 !== '' && f.size > 0 && !rules.reserved.includes(rel) && !wanted.has(rel.toLowerCase()))
    .map(([rel]) => rel);
  return { missing: [], drive_only: driveOnly };
}
