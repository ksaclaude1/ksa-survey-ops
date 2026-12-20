// Drive 레이아웃의 단일 출처 — 날짜 폴더 밑에 관리자 PC와 같은 {날짜}_{이름}(조사DB). 경로를 바꿀 땐 이 파일만 고치면 sessions·complete
// 양쪽에 반영된다. exe가 보내는 rel(DB/…, GPSLog/… 등)은 그대로 dbDir 밑에, rst/…만 계산용 rstDir 밑에 놓인다(dirFor).
export const ROOT = 'KSA_조사관리';

// 14차: 조사DB·ETC만 ROOT 바로 밑에 두고, 나머지 최상위 폴더는 ROOT/시스템 밑으로 — 사람이 Drive에서 손으로, 아무 때나 옮긴다.
// 아래 함수들은 옛 경로([ROOT, X, …])를 그대로 내고, 실제 자리는 storage가 X마다 고른다(drive.ts walk·ci/compute.py SystemFolders):
// 시스템/X가 있으면 그것 → 없고 옛 X가 있으면 그것 → 둘 다 없으면 시스템/X에 만든다.
export const SYSTEM_DIR = '시스템';
export const SYSTEM_MOVED = ['계산용', '결과', '조사구역_바운더리', '네트워크_링크', '설치'];

export function dbDir(day: string, name: string): string[] {
  return [ROOT, '조사DB', day, `${day}_${name}(조사DB)`];
}

// 그날 조사DB 밑 — 조사자별 폴더(dbDir의 마지막 칸)가 자식으로 나란히 있다. download_list(Task 22a)가 그날
// 전체를 통째로 내려받을 때 이걸로 누가 올렸는지 나열한다.
export function dbDayRoot(day: string): string[] {
  return [ROOT, '조사DB', day];
}

// 169차: iWizard가 추출해 올린 SHP 결과(ci/iwizard_shp.py destination과 같다) — 날짜 = YYYYMMDD, 그 밑 iWizard 하위 폴더 그대로.
export function shpDayDir(day: string): string[] {
  return [ROOT, '조사DB', 'shp', day];
}

// 12-20 사용자 「iwizard 완료 로그 클라우드에 저장」: 요청이 끝날 때(완료·실패·확인 필요) 로그 txt — day = YYYY-MM-DD → 폴더 YYYYMMDD.
// 날짜 모양이 아닌 이름이라 조사DB 날짜 폴더를 훑는 곳(정리·계산·이름 바꾸기)은 건드리지 않는다(shp와 같음).
export function iwizardLogDir(day: string): string[] {
  return [ROOT, '조사DB', 'iWizard_로그', day.replaceAll('-', '')];
}

// 계산용 rst — 엔진이 읽는 곳. 7일 지난 날짜 폴더는 sessions가 지운다(session.ts removeOldRstDays).
export function rstRoot(): string[] {
  return [ROOT, '계산용', 'rst'];
}

export function rstDir(day: string, name: string): string[] {
  return [...rstRoot(), day, name];
}

// rel의 폴더 칸(dirNames)이 놓일 Drive 경로. 첫 칸이 rst(대소문자 무시)면 rstDir 밑으로 — 그 rst 칸 자체는 rstDir이 대신한다.
export function dirFor(day: string, name: string, dirNames: string[]): string[] {
  return dirNames[0]?.toLowerCase() === 'rst' ? [...rstDir(day, name), ...dirNames.slice(1)] : [...dbDir(day, name), ...dirNames];
}

// 152차 영상조사DB(사용자 11-26 「업로더에 영상조사DB 업로더 탭 … 클라우드에 영상조사DB 폴더 … 거기에 올려줘」): 일반 조사DB와 같은 모양,
// 이름은 폴더 이름의 {이름}(label). 그 안 DB/etc.db는 그날 ETC 폴더에 videoEtcName으로 복사 — 병합(ci/etc_merge.py {날짜}_*_etc.db)에 같이 든다.
export function videoDbDir(day: string, label: string): string[] {
  return [ROOT, '영상조사DB', day, `${day}_${label}(조사DB)`];
}

export function videoEtcName(day: string, label: string): string {
  return `${day}_${label}_영상_etc.db`;
}

// 그날 ETC 폴더는 조사자 모두가 같이 쓴다 — 누구 것인지는 파일 이름(etcName)으로 가른다.
export function etcDir(day: string): string[] {
  return [ROOT, 'ETC', `${day}_ETC`];
}

export function etcName(day: string, name: string): string {
  return `${day}_${name}_etc.db`;
}

// 도시별 바운더리 SHP·요약 txt. 보조 폴더(txt)는 이 경로 뒤에 ['txt']를 붙여 쓴다(assets.ts).
export function boundaryDir(city: string): string[] {
  return [ROOT, '조사구역_바운더리', city];
}

// 메인도로 바운더리 SHP를 따로 넣었을 때(5차 B) — 도시 바운더리 폴더 밑 '메인도로'(필요할 때 ensurePath로 만든다).
export function mainBoundaryDir(city: string): string[] {
  return [...boundaryDir(city), '메인도로'];
}

// 도시별 링크 SHP 묶음(_link.dat 대신, Ruling R7) — 도시마다 따로.
export function networkDir(city: string): string[] {
  return [ROOT, '네트워크_링크', city];
}

// KSA 도로망(조사자 PC 프로그램이 쓰는 _link.dat·_vertex.dat·_linkBound.dat + 링크 속성 LINK.dbf, Plan 4 T4) — 계산 엔진이 읽는다.
export function networkKsaDir(city: string): string[] {
  return [...networkDir(city), 'KSA'];
}

// 9차: 조사자 PC용 업로더 exe(55차 KSA_Uploader_vNN.exe + .sha256, 옛 KSA_Uploader.exe) — 관리자가 [설정]에서 올리고, 홈페이지가 여기서 내려준다.
export function installerDir(): string[] {
  return [ROOT, '설치'];
}

// 12-16(사용자 「공지에 파일이 안올라가네. 내려 받을 수도 있어야 돼. 이미지도 보여지게」): 공지 첨부 한 폴더(이름 앞 n{시각}_로 안 겹침)
export function noticeDir(): string[] {
  return [ROOT, '공지첨부'];
}

// 30차: 하루 ETC 병합본(러너 ci/etc_merge.py가 올린다) — 31차: ETC 밑 ETC_병합/{날짜}_ETC/etc.db(날짜 = YYYYMMDD, 날짜마다 폴더 하나,
// 같은 폴더에 병합_리포트.txt. 전날 것은 그대로 남는다). 폴더는 러너가 만든다(drive.file — 앱이 만든 것만 보인다).
// 처음 기준 DB는 관리자가 ETC_병합/기준/ 에 손으로 넣는다(docs/etc-merge.md).
export function etcMergedDir(): string[] {
  return [ROOT, 'ETC', 'ETC_병합'];
}

// 30차 리뷰 m11: 관리자가 [설정]에서 올리는 처음 기준 DB(앱이 만든 파일이라 drive.file로 러너가 본다).
// 같은 이름이면 교체 — 러너(ci/etc_merge.py pick_base)는 그 폴더의 이름순 첫 .db.
export const ETC_BASE_NAME = 'ETC_start_base.db';

export function etcBaseDir(): string[] {
  return [...etcMergedDir(), '기준'];
}

export const ETC_MERGED_NAME = 'etc.db';

export function etcMergedDayDir(day: string): string[] {
  return [...etcMergedDir(), `${day}_ETC`];
}

// 32차 이전 ETC 들여오기(asset_sessions kind etc_import): 파일 이름이 etcName 모양이어야 한다 — 앞 8자리 = 날짜 폴더(etcDir).
export const ETC_IMPORT_RE = /^(\d{8})_(.+)_etc\.db$/;

// 90차: 공사정보(네이버 납품 GeoJSON) — 러너(ci/etc_merge.py publish_road_control)가 병합 뒤 ETC/공사정보/에 올린다.
// 91차: 누적 파일 하나(처음 만든 N1_road_control_v{첫날}_all.geojson에 새 건만 붙임). road_control_ids.json = 번호 장부(러너만).
// 96차: 날마다 그날 새 건만 N1_road_control_v{그날}_all.geojson(.zip) — 아래 roadControlZipName.
export function roadControlDir(): string[] {
  return [ROOT, 'ETC', '공사정보'];
}

export const ROAD_CONTROL_RE = /^N1_road_control_v\d{8}_all\.geojson$/;
// 92차: 화면 [공사정보 내려받기] = 같은 이름의 .zip(누적 json + SHP 묶음, SHP에만 etcinfo 칸). 러너가 json과 같이 올린다.
export const ROAD_CONTROL_ZIP_RE = /^N1_road_control_(v\d{8}_all|\d{8})\.zip$/; // 121차 N1_road_control_{그날}.zip, 그 전 v{그날}_all
// 96차(네이버 회신 "누적분이 아니라 해당일 조사로 새로 취득한 건만"): 날마다 그날 새 건만 담은 파일 — day = 'YYYY-MM-DD'.
// 누적본(road_control_master.geojson)은 러너가 안에서만 쓴다(화면에 안 줌).
export const roadControlZipName = (day: string): string => `N1_road_control_${day.replaceAll('-', '')}.zip`;
export const roadControlOldZipName = (day: string): string => `N1_road_control_v${day.replaceAll('-', '')}_all.zip`;
