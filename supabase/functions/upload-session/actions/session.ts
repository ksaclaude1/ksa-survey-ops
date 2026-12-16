// sessions 액션: 그날 폴더를 한 번만 읽고, 파일마다 재개형(resumable) 업로드 URL을 내준다. 이미 같은 md5면 skip.
import { foldTree, type DriveFile, type Storage } from '../drive.ts';
import { asObject, type Rules, type UploadFile, validateDay, validateFiles, isPastDay, isCalendarDay, riyadhToday } from '../validate.ts';
import { HttpError } from '../errors.ts';
import { dirFor, rstDir, rstRoot } from '../paths.ts';
import { readDayTree } from '../day_tree.ts';
import type { Logger } from '../google_token.ts';
import { isCompleted } from './complete.ts';
import { orOld, type Db } from '../db.ts';

type Result = { rel: string; url: string } | { rel: string; skip: true };
// 1단계에서 정한 발급 한 건: 기존 파일(appProperties는 이미 새 값으로 바꿔 둠)이거나, dirNames 폴더에 새로 만들 파일.
type Issue = { existing: DriveFile } | { dirNames: string[]; fileName: string };

// 아직 다 안 올라간 파일(자리표시)도 선언 크기로 센다 — URL만 잔뜩 받아 두는 식으로 상한을 피하지 못하게.
function weight(f: DriveFile): number {
  return Math.max(f.size, f.declared);
}

// 실제 내용이 올라간 파일인가. 자리표시엔 md5가 없고, Drive가 빈 내용의 md5를 줄 수도 있어 크기도 본다.
function hasContent(f: DriveFile): boolean {
  return f.md5 !== '' && f.size > 0;
}

// 이번 요청이 새 교체인가: 올라간 내용이 있고, 지난번에 청한 것과 다른 내용일 때만. 같은 내용의 재시도(runner.py는
// 재시도마다 다시 청한다)나 한 번도 안 올라간 자리표시를 다시 청하는 건 리비전이 늘지 않으니 세지 않는다.
function isNewReplacement(existing: DriveFile, file: UploadFile): boolean {
  return hasContent(existing) && file.md5 !== existing.pending;
}

// 하루 상한(H1)·지난날 덮어쓰기 금지(M1). tree = 그날 폴더 전체(소문자 키, 이번 요청에서 앞서 발급한 파일 포함),
// existing = 바꿔 올릴 같은 rel(md5 다름).
export async function assertAllowed(
  rules: Rules,
  day: string,
  file: UploadFile,
  tree: Map<string, DriveFile>,
  existing: DriveFile | undefined,
  now: Date,
  completed: () => Promise<boolean>,
  edit: boolean,
): Promise<void> {
  // 지난날 완료분 덮어쓰기는 조사자가 [조사DB 수정]으로 고칠 때(edit:true)만 받는다. 아래 상한은 수정에도 그대로.
  if (existing && !edit && isPastDay(day, now) && (await completed())) throw new HttpError(409, 'already_completed');

  // 다른 내용을 청하는 교체 횟수 상한. md5는 클라이언트가 주장하는 값이라 이것만으론 리비전을 못 막는다(아래 발급 총량).
  if (existing && isNewReplacement(existing, file) && existing.replacements >= rules.max_replacements_per_file) {
    throw new HttpError(429, 'limit');
  }

  const key = file.rel.toLowerCase();
  if (key.startsWith('gpslog/')) {
    const dirOf = (rel: string) => rel.split('/').slice(0, 2).join('/');
    const dirs = new Set([...tree.keys()].filter((rel) => rel.startsWith('gpslog/')).map(dirOf));
    if (!dirs.has(dirOf(key)) && dirs.size >= rules.max_gpslog_dirs_per_day) throw new HttpError(429, 'limit');
  }

  // 같은 rel은 교체라 개수가 늘지 않고, 크기는 (새 크기, 지금 크기) 중 큰 쪽으로 한 번만 센다.
  // 중개 함수 자신의 파일(reserved)은 세지 않는다.
  const uploaded = [...tree].filter(([rel]) => !rules.reserved.includes(rel)).map(([, f]) => f);
  const count = uploaded.length + (existing ? 0 : 1);
  const current = existing ? weight(existing) : 0;
  const bytes = uploaded.reduce((sum, f) => sum + weight(f), 0) - current + Math.max(file.size, current);
  if (count > rules.max_files_per_day || bytes > rules.max_bytes_per_day) throw new HttpError(429, 'limit');

  // ponytail: Drive는 교체 전 내용을 리비전으로 남기고 그것도 용량에 잡힌다. 살아 있는 URL마다 다른 내용을 올릴 수
  // 있으니, 그날 발급한 URL 전부(발급 횟수 × 크기)에 이번 요청을 더한 발급 총량 상한이 리비전의 천장이다.
  // 더 줄이려면 DB 카운터나, 교체 대신 지우고 새로 만들기로 바꾼다.
  const issued = uploaded.reduce((sum, f) => sum + f.issued * weight(f), 0) + Math.max(file.size, current);
  if (issued > rules.max_issued_bytes_per_day) throw new HttpError(429, 'limit');
}

// 48차: 그 사람 그날 제출 상태('완료'|'없음'|null). day = 'YYYYMMDD'. 새 SQL 함수가 아직 없으면(Edge 먼저 배포) null — 막지 않는다.
export async function dayState(db: Db, name: string, day: string): Promise<string | null> {
  const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;
  return await orOld(db.rpc<string | null>('upload_day_state', { p_name: name, p_day: iso }), async () => null);
}

// 409 marked_none의 detail — 화면에 그대로 보여도 되는 이유 글자.
export const MARKED_NONE_DETAIL = "그날은 '조사 없음'으로 제출돼 있어 올릴 수 없습니다 — 홈페이지 [조사DB 수정]에서 바꾼 뒤 다시 올리세요";

// 48차: [조사DB 수정] → 다시 올리기 직전 그날 '없음' 표시를 지운다({removed: 0|1}). day = 'YYYYMMDD'.
export async function dayUnskip(db: Db, name: string, day: string): Promise<{ removed: number }> {
  const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;
  // 리뷰 M3: 마이그레이션보다 Edge가 먼저면 함수가 없다 — 그땐 sessions도 막지 않으니 0(지울 것 없음)
  return { removed: await orOld(db.rpc<number>('upload_unskip', { p_name: name, p_day: iso }), async () => 0) };
}

const RST_KEEP_DAYS = 7;

function utcDay(day: string, offsetDays: number): Date {
  return new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6, 8)) + offsetDays));
}

// 계산용/rst 밑 날짜 폴더 중 기준일보다 7일 넘게 앞선 것을 지운다(8일 전은 지우고 7일 전은 둔다). 기준일 = 올리는 날과 오늘(사우디) 중
// 이른 쪽 — 내일 날짜로 올려도 아직 올릴 수 있는 날(오늘-7, validateDay)은 지우지 않는다. 이름이 YYYYMMDD 날짜가 아닌 폴더는
// 건드리지 않는다. 정리는 덤이라 실패해도 던지지 않고 날짜만 한 줄 남긴다 — 업로드는 계속.
async function removeOldRstDays(storage: Storage, day: string, now: Date, log: Logger): Promise<void> {
  const base = isPastDay(day, now) ? day : riyadhToday(now).replaceAll('-', '');
  // isPastDay(x, cutoff) = x가 (기준일 - 7일)보다 앞선 날인가. cutoff는 그 날 UTC 자정 — 사우디로도 같은 날이다.
  const cutoff = utcDay(base, -RST_KEEP_DAYS);
  let folders: { id: string; name: string }[];
  try {
    const rootId = await storage.findPath(rstRoot());
    folders = rootId ? await storage.listChildren(rootId) : [];
  } catch {
    log('rst_cleanup_failed', day);
    return;
  }
  for (const folder of folders) {
    if (!isCalendarDay(folder.name) || !isPastDay(folder.name, cutoff)) continue;
    try {
      await storage.removeFolder(folder.id);
    } catch {
      log('rst_cleanup_failed', folder.name);
    }
  }
}

export async function sessions(
  storage: Storage,
  rules: Rules,
  name: string,
  body: unknown,
  now: Date,
  log: Logger = console.error,
  stateOf: (day: string) => Promise<string | null> = async () => null,
  // 106차 전체 다시 계산: 켜져 있으면(Edge 비밀값 RST_CLEANUP_OFF=1) 옛 rst 날짜 폴더를 지우지 않는다 — 사용자가 Drive에 다시 넣은 옛 rst 보호.
  keepOldRst = false,
): Promise<{ results: Result[] }> {
  const { day, files: rawFiles, edit: rawEdit } = asObject(body);
  if (rawEdit !== undefined && typeof rawEdit !== 'boolean') throw new HttpError(400, 'bad_request');
  const edit = rawEdit === true;

  validateDay(day as string, now);
  const dayValue = day as string;
  const files = validateFiles(rawFiles, rules, dayValue);
  if (files.length === 0) throw new HttpError(400, 'bad_request');
  // 조사DB + 계산용 rst를 rel 키 하나로 — 상한·교체·지난날 검사는 폴더가 둘인 걸 모른다.
  const rawTree = await readDayTree(storage, dayValue, name);
  // 48차: 그날 '오늘 조사 없음'으로 냈고 그날 폴더에 올라간 파일이 없으면 edit여도 안 받는다(지난 날을 늘 edit로 보내는 옛 exe v20도
  // 막히게). 되돌리는 길은 day_unskip — exe v21 [조사DB 수정] → 다시 올리기가 첫 sessions 직전에 부른다.
  // 리뷰 I1: 파일이 이미 있으면(올리는 중·대기 중 재시도에 누가 '없음'을 누름) 막지 않는다 — 48차 전처럼 끝까지 올리고 complete가 '완료'로
  // 덮어쓴다. 파일이 있는 날엔 물을 일도 없어 묶음마다 RPC가 늘지 않는다.
  const hasFiles = [...rawTree.keys()].some((rel) => rel.toLowerCase() !== '_manifest.json');
  if (!hasFiles && (await stateOf(dayValue)) === '없음') throw new HttpError(409, 'marked_none', MARKED_NONE_DETAIL);
  const tree = foldTree(rawTree);
  // Drive에 있는 rel(원래 대소문자). 이번 요청에서 새로 만들 파일도 더해, 뒤 파일이 그 폴더 대소문자를 따르게 한다.
  const rels = [...rawTree.keys()];
  let completed: Promise<boolean> | undefined;
  const completedOnce = () => (completed ??= isCompleted(storage, tree));

  // 1단계: 쓰기 전에 전부 정한다. 파일을 하나씩 차례로 보낸 것과 똑같이, 앞에서 발급한 파일이 뒤 파일의 상한에
  // 잡히도록 tree를 메모리에서 갱신해 가며 본다. 하나라도 걸리면 아무것도 쓰지 않고 전체를 거부한다.
  // ponytail: 동시에 온 일괄 요청들은 같은 스냅숏으로 각자 상한을 통과할 수 있어, k개가 한꺼번에 오면 최대
  // 약 k × max_bytes_per_day까지 넘친다. exe는 job 잠금 아래 job당 sessions 한 번만 보낸다. 막아야 하면 DB 카운터나 잠금.
  const plan: (Issue | null)[] = [];
  for (const file of files) {
    const key = file.rel.toLowerCase();
    const existing = tree.get(key);
    if (existing && existing.md5 === file.md5) {
      plan.push(null);
      continue;
    }

    await assertAllowed(rules, dayValue, file, tree, existing, now, completedOnce, edit);

    if (existing) {
      existing.replacements += isNewReplacement(existing, file) ? 1 : 0;
      // 선언 크기는 줄이지 않는다 — 앞서 내준 큰 URL이 아직 살아 있을 수 있어서(줄이면 상한을 우회한다).
      existing.declared = Math.max(file.size, existing.declared);
      existing.pending = file.md5;
      existing.issued += 1;
      plan.push({ existing });
      continue;
    }

    // 새 파일: 이미 있는 폴더는 Drive에 있는 그 대소문자 그대로 쓴다 — 대소문자만 다른 폴더를 새로 만들지 않는다.
    const segments = file.rel.split('/');
    const fileName = segments.pop()!;
    const dirPrefix = `${segments.join('/').toLowerCase()}/`;
    const sibling = rels.find((r) => r.toLowerCase().startsWith(dirPrefix));
    const dirNames = sibling ? sibling.split('/').slice(0, segments.length) : segments;
    rels.push([...dirNames, fileName].join('/'));
    // createPlaceholder가 만들 자리표시와 같은 값(내용 없음, 선언 크기, 발급 1회).
    tree.set(key, { id: '', md5: '', size: 0, declared: file.size, replacements: 0, pending: '', issued: 1 });
    plan.push({ dirNames, fileName });
  }

  // 2단계: 정한 대로 쓴다. 도중에 Drive 쓰기가 실패하면 오류를 그대로 올린다 — 이미 쓴 자리표시·발급 횟수는 남아
  // 계속 상한에 잡힌다(안전한 쪽). exe가 다시 청하면 그것들은 기존 파일로 보인다.
  const folders = new Map<string, string>();
  const results: Result[] = [];
  let rstDirCreated = false;
  for (const [i, issue] of plan.entries()) {
    const { rel, size } = files[i];
    if (!issue) {
      results.push({ rel, skip: true });
      continue;
    }

    let id: string;
    if ('existing' in issue) {
      const e = issue.existing;
      // [조사DB 수정]으로 내용 있는 파일을 바꾸기 전: 지금 내용을 영구 리비전으로 남긴다. 실패해도 업로드는 막지 않는다.
      if (edit && hasContent(e)) {
        try {
          await storage.keepHeadRevision(e.id);
        } catch {
          log('keep_revision_failed', dayValue);
        }
      }
      await storage.setDeclared(e.id, e.declared, e.replacements, e.pending, e.issued);
      id = e.id;
    } else {
      const dirKey = issue.dirNames.join('/');
      let folderId = folders.get(dirKey);
      if (!folderId) {
        // 그날 rst 폴더를 이번에 처음 만드는가(=그날 이 조사자의 첫 rst) — 그때만 옛 날짜 정리를 한다.
        // folders 캐시 덕에 rst 폴더(rel은 rst/{파일}뿐)는 한 요청에서 한 번만 여기 온다.
        if (issue.dirNames[0]?.toLowerCase() === 'rst' && !(await storage.findPath(rstDir(dayValue, name)))) rstDirCreated = true;
        folderId = await storage.ensurePath(dirFor(dayValue, name, issue.dirNames));
        folders.set(dirKey, folderId);
      }
      id = await storage.createPlaceholder(folderId, issue.fileName, size);
    }
    results.push({ rel, url: await storage.startUpload(id, size) });
  }
  if (rstDirCreated && !keepOldRst) await removeOldRstDays(storage, dayValue, now, log);
  return { results };
}
