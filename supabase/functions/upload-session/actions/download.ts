// download_list 액션: 관리자 PC(Task 23a 내려받기)가 그날 조사DB + ETC를 통째로 받아갈 목록을 낸다.
// 계산용(rst)은 파일을 전혀 보지 않는다(조사DB 밑 조사자별 폴더·ETC 폴더만 본다) — 그래서 따로 걸러내는 코드가
// 없어도 "계산용/은 넣지 않는다"가 그냥 성립한다.
// 반환 경로는 Drive 모양이 아니라 관리자 PC 디스크 모양(Windows): 조사DB/{day}/{day}_{이름}(조사DB)/{rel} →
// ##조사데이터/{day}_{이름}(조사DB)/{rel}, ETC/{day}_ETC/{file} → ETC/{day}_ETC/{file} 그대로. 그 디스크에 실제로
// 쓸 이름이라 각 칸은 validSegment를 다시 통과해야 하고, 대소문자만 다른 두 rel이 같은 PC 경로로 접히면 Drive
// 순서(=storage.listTree가 이미 orderBy=createdTime로 주는 순서)상 먼저 온 것만 남기고 나머지는 skipped_names에
// 모은다 — 둘 다 조용히 사라지면 안 된다(하나는 받고 다른 하나는 사람이 알아야 하므로). 안전하지 않은 이름도
// 같은 식으로 그 파일만 빼고 이름을 skipped_names에 모은다(막지 않고 건너뜀 — 나머지는 받아야 하므로).
// 내용 없이 선언만 된 자리표시(md5 없는 파일)는 세기만 하고 뺀다 — 아직 받을 내용이 없다.
import type { Db } from '../db.ts';
import type { Storage } from '../drive.ts';
import { HttpError } from '../errors.ts';
import { validSegment } from '../validate.ts';
import { dbDayRoot, etcDir, ROOT, shpDayDir } from '../paths.ts';

type DownloadFile = { id: string; path: string; size: number; md5: string };

export type DownloadList = {
  files: DownloadFile[];
  placeholders: number;
  skipped_names: string[];
  // 12-15(사용자 「빠진 파일이나 용량이 누락되면 … 3번 다시 받고 아니면 알려줘」): files에서 뺀 것(자리표시·안전하지 않은 이름·
  // 대소문자 겹침)의 PC 경로 — iWizard 실행기가 자기 폴더에 이게 있으면 다시 받고, 끝까지 남으면 실패로 알린다.
  excluded: string[];
  access_token: string;
  expires_in: number;
};

const PC_ROOT = '##조사데이터';

// rel("GPSLog/a.gpx" 등)의 칸 하나하나가 Windows 디스크 이름으로 안전한가.
function safeRel(rel: string): boolean {
  return rel.split('/').every(validSegment);
}

// 한 폴더(조사자의 조사DB 폴더, 또는 ETC 폴더)의 트리를 걸러 files/skipped_names/placeholders에 쌓는다.
// toPath = 그 폴더 안 rel을 관리자 PC 경로로 바꾸는 함수. seen = 이 폴더에서 이미 나온 PC 경로(소문자) —
// 대소문자 쌍둥이가 같은 Windows 경로로 접히면 먼저 나온 것만 files에 넣고 나머지는 skipped_names에 남긴다.
async function collect(
  storage: Storage,
  folderId: string,
  toPath: (rel: string) => string,
  files: DownloadFile[],
  skippedNames: string[],
  excluded: string[] = [],
): Promise<number> {
  let placeholders = 0;
  const seen = new Set<string>();
  for (const [rel, f] of await storage.listTree(folderId)) {
    if (!safeRel(rel)) {
      skippedNames.push(rel);
      excluded.push(toPath(rel));
      continue;
    }
    const path = toPath(rel);
    const key = path.toLowerCase();
    if (seen.has(key)) {
      skippedNames.push(rel);
      excluded.push(path);
      continue;
    }
    seen.add(key);
    if (f.md5 === '') {
      placeholders += 1;
      excluded.push(path);
      continue;
    }
    files.push({ id: f.id, path, size: f.size, md5: f.md5 });
  }
  return placeholders;
}

// 177차: video = true면 영상조사DB/{day}/{폴더}도 '##영상조사데이터/{폴더}/{rel}'로 (iWizard 실행기만 씀 — 일반 내려받기는 그대로)
export const PC_VIDEO_ROOT = '##영상조사데이터';

export async function downloadList(storage: Storage, db: Db, actor: string, day: string, video = false): Promise<DownloadList> {
  const me = await db.rpc<{ is_admin: boolean; is_viewer?: boolean }>('app_me', { p_actor: actor });
  if (!me.is_admin && me.is_viewer !== true) throw new HttpError(403, 'forbidden'); // 171차: 열람자도 받기

  const files: DownloadFile[] = [];
  const skippedNames: string[] = [];
  const excluded: string[] = [];
  let placeholders = 0;

  const roots: [string[], string][] = [[dbDayRoot(day), PC_ROOT]];
  if (video) roots.push([[ROOT, '영상조사DB', day], PC_VIDEO_ROOT]);
  for (const [drivePath, pcRoot] of roots) {
    const dayRootId = await storage.findPath(drivePath);
    if (!dayRootId) continue;
    for (const child of await storage.listChildren(dayRootId)) {
      if (!validSegment(child.name)) {
        // 폴더 이름 자체가 안전하지 않으면 그 밑으로는 PC 경로를 만들 수 없다 — 폴더 하나로 뭉뚱그리지 않고
        // 그 안의 파일마다 {folder}/{rel}로 skipped_names에 남긴다(어떤 파일이 빠졌는지 알 수 있게).
        for (const [rel] of await storage.listTree(child.id)) {
          skippedNames.push(`${child.name}/${rel}`);
          excluded.push(`${pcRoot}/${child.name}/${rel}`);
        }
        continue;
      }
      placeholders += await collect(storage, child.id, (rel) => `${pcRoot}/${child.name}/${rel}`, files, skippedNames, excluded);
    }
  }

  const etcId = await storage.findPath(etcDir(day));
  if (etcId) {
    placeholders += await collect(storage, etcId, (rel) => `ETC/${day}_ETC/${rel}`, files, skippedNames, excluded);
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const { token, expiresIn } = await storage.accessToken();
  return { files, placeholders, skipped_names: skippedNames, excluded, access_token: token, expires_in: expiresIn };
}

/** 169차: .shp인데 같은 폴더·같은 이름(대소문자 무시)의 .shx·.dbf가 없는 것들(확장자 뺀 rel) — 덜 올라간 결과. */
export function shpIncomplete(rels: string[]): string[] {
  const have = new Set(rels.map((r) => r.toLowerCase()));
  const out: string[] = [];
  for (const r of rels) {
    const m = /^(.*)\.shp$/i.exec(r);
    if (m && !['shx', 'dbf'].every((x) => have.has(`${m[1]}.${x}`.toLowerCase()))) out.push(m[1]);
  }
  return out.sort();
}

/** 'YYYYMMDD' → 'YYYYMMDD_survey_Data.zip' (실행기 ci/iwizard_shp.py zip_name과 같다) */
export const shpZipName = (day: string) => `${day}_survey_Data.zip`;

export type ShpList =Omit<DownloadList, 'excluded'> & { incomplete: string[] };

// 169차 shp_list(사용자 「관리 페이지 조사 DB 옆에 iWizard 추출 SHP 결과물 다운로드」): 그날 Drive 조사DB/shp/YYYYMMDD 밑 전부
// (하위 폴더 구조 그대로 → 'YYYYMMDD_SHP/{rel}'). 관리자만(download_list와 같은 규칙). 파일은 브라우저가 이 접근 토큰으로 Drive에서
// 바로 받는다(Supabase 전송량을 안 씀). 자리표시(내용 없음)·.shp 짝 빠짐(incomplete)이 있으면 화면이 받지 않는다(미완료).
export async function shpList(storage: Storage, db: Db, actor: string, day: string): Promise<ShpList> {
  const me = await db.rpc<{ is_admin: boolean; is_viewer?: boolean }>('app_me', { p_actor: actor });
  if (!me.is_admin && me.is_viewer !== true) throw new HttpError(403, 'forbidden'); // 171차: 열람자도 받기
  const files: DownloadFile[] = [];
  const skippedNames: string[] = [];
  let placeholders = 0;
  const rels: string[] = [];
  const dirId = await storage.findPath(shpDayDir(day));
  if (dirId) {
    placeholders = await collect(storage, dirId, (rel) => {
      rels.push(rel);
      return `${day}_SHP/${rel}`;
    }, files, skippedNames);
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // 12-17 사용자 「shp 올릴 때 20261217_survey_Data.zip 이 포맷으로 업로드 해서 바로 이 포맷으로 내려받기」: 실행기 v21부터 zip 하나로 올린다 —
  // 있으면 그 zip만, 받는 곳 바로 밑에(폴더 없이). 옛 날짜(파일 낱개)는 그대로 YYYYMMDD_SHP/….
  const zip = files.find((f) => f.path === `${day}_SHP/${shpZipName(day)}`);
  if (zip) {
    const { token, expiresIn } = await storage.accessToken();
    return { files: [{ ...zip, path: shpZipName(day) }], placeholders: 0, skipped_names: [], incomplete: [], access_token: token, expires_in: expiresIn };
  }
  const { token, expiresIn } = files.length ? await storage.accessToken() : { token: '', expiresIn: 0 };
  return { files, placeholders, skipped_names: skippedNames, incomplete: shpIncomplete(rels), access_token: token, expires_in: expiresIn };
}
