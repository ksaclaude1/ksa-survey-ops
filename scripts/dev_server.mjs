// 개발용(배포 안 함): web/ 정적 파일 + 진짜 함수 handler(PGlite + FakeDrive)를 http://127.0.0.1:8787 에 띄운다.
//   node scripts/dev_server.mjs
// 사용자·PIN은 테스트 전용 값이다(실제 PIN 아님): admin(숨은 소유자·관리자, 6차 A — 운영처럼 이름 목록에 없고 [admin 로그인]으로) 9999,
// 배준호(소유자 아닌 관리자+조사자) 0000, 김봉근(조사자) 1111,
// 부관리자(소유자 아닌 관리자, 조사자 아님 — 5차 A 권한 e2e용) 3333, 이광수(조사자) 9999 — 오늘 완료인데 rst_files=0(화면의 'rst 없음' 경고용, 다른 시나리오는 건드리지 않는다).
// 도시 `테스트시`는 web/js/lib/fixtures(Task 11)의 바운더리로 채우고, 오늘 제출·일일 km 몇 줄을 넣는다.
// 링크: FakeDrive의 KSA_조사관리/네트워크_링크/테스트시/ 에 fixtures link.shp·shx·dbf(지도 자동 불러오기, 5차 B).
// txt: …/조사구역_바운더리/테스트시/txt/ZD_001.txt (현황 [txt] 내려받기 — ZD_002는 일부러 없음).
// 메인도로 칸: mainmesh·mainlink 픽스처의 Jeddah 칸 2개(M-9978-7170-14 = 김봉근 1주차, M-9979-7170-14 = 미배정).
// 실패 주입: 페이지를 `/?fail=set_dates,dashboard`로 열면 그 페이지가 보낸 해당 action은 500 {"error":"internal"}
// (Referer의 쿼리를 본다 — e2e가 page.goto 한 번으로 켠다). `/?empty_city=1`로 열면 dashboard 응답의 도시를
// 빈 상태로 바꿔 보낸다(도시 없음 화면 e2e용). action `__test_reset_submission {name}`은 그 이름의 오늘 제출
// 행을 지워 미완료로 되돌린다. action `__test_set_last_processed_day {city_id, day}`는 cities.last_processed_day를
// 직접 심는다(Plan 4 engine_record만 채우는 값이라 [오늘 완료] 토글 e2e가 직접 켤 방법이 없어서).
// action `__test_set_done {city_id, bid, done_m, done_rk4_m}`은 계산값 두 열을 직접 심는다(T2b 상태 고르기 e2e). 셋 다
// 실제 app_* 액션엔 없음 — e2e 시나리오를 서로 독립적으로 만드는 용도. (Plan 4 T9: `__test_add_run {day, status ok|failed|queued, age_min?,
// warnings?, error?}`은 끝난 계산 run을 심고, GitHub dispatch는 가짜로 받기만 한다 — run은 queued로 남는다.)
// 업로드(Task 26): 브라우저는 조각을 /api로(asset_chunk, X-* 헤더 + 바이트) 보내고 함수가 FakeDrive로 PUT한다 — 운영과 같은
// 경로. 환경변수 CHUNK_BYTES(256 KiB 배수)를 주면 config.js의 UPLOAD_CHUNK_BYTES를 그 값으로 바꿔 서빙한다(e2e가 작은 조각으로).
// 조각 실패 주입(대상 파일 = 업로드 주소의 target마다 한 번씩):
//   `/?fail=upload_once`     처음 조각 요청 3개(자동 재시도 2번까지 포함)를 500(Drive로 안 감) — 자동 재시도로도 못 넘는
//                            '실패' → [다시 시도]·[이어서 하기] e2e용.
//   `/?fail=corrupt_once`    첫 데이터 조각의 마지막 바이트를 바꿔 Drive로 — 올린 뒤 Drive 확인(R21) e2e용.
// 44차: `/?fail=new_missing_once`(첫 boundaries_overwrite = 409 new_missing, 서버엔 안 감).
// 24차: `/?fail=no_add_only`(boundaries_add_only = 옛 Edge처럼 400), `/?fail=add_only_lost_once`(첫 저장 응답만 500, 서버는 넣음).
//   `/?fail=chunk_lost_once` 첫 번째 '중간 이후' 조각(start > 0)은 Drive가 받지만 응답을 500으로 — 자동 재시도가
//                            상태 질의로 받은 데부터 잇는지 e2e용.
//   `/?fail=chunk_fail_hard` '중간 이후' 조각을 3번 500(Drive로 안 감, 상태 질의는 통과) — 자동 재시도도 다 쓰고 '실패',
//                            [이어서 하기]가 같은 주소로 받은 데부터 잇는지 e2e용.
// RETRY_MS(쉼표 구분 ms)를 주면 config.js의 UPLOAD_RETRY_MS를 바꿔 서빙한다(e2e가 2초·5초를 기다리지 않게).
// Google Sheets는 FakeSheets 하나(메모리) — 11차 [시트 업로드]가 쓰고 `__test_sheet_tabs`가 탭 이름·값을 돌려주며,
// 6차 D [시트에서 도시 만들기]의 sheet_tabs·sheet_values가 같은 가짜에서 읽는다(SHEET_TABS).
// 6차 B 구글 지도: config.js GMAPS_URL을 늘 가짜 스텁(scripts/fake_gmaps.js → /__fake_gmaps.js)으로 바꿔 서빙한다(dev에선 진짜
// 구글 키가 리퍼러 제한으로 안 된다). `/?gmaps=fake`(또는 `=reject` — 스텁이 gm_authFailure를 부름)로 열면 map_settings 응답의
// maps_api_key를 그 값으로 바꿔 보낸다 — DB 값은 그대로라 다른 시나리오는 Leaflet 그대로. `?gmaps=real`이면 스텁 대신
// 진짜 구글(키 없이, /__fake_gmaps.js가 maps.googleapis.com으로 302) — 9차 '구글이 바운더리를 가림' 회귀 e2e.
// 14차: DRIVE_LAYOUT=old면 FakeDrive에 옛 배치(KSA_조사관리 바로 밑 계산용·결과·조사구역_바운더리·네트워크_링크·설치)를 미리
// 만들어 둔다 — 함수가 그 자리를 그대로 쓰는지. 없으면 빈 Drive라 함수가 새 배치(KSA_조사관리/시스템/…)에 만든다.
// 30차: `__test_etc_merge {status|null, error?, files?, age_min?, bytes?}`가 오늘 ETC 병합 상태(·병합본 파일)를 심는다.
// 34차: `__test_control_info`가 통제정보 행·zip을 심는다(아래). 45차: `__test_counted`가 센 링크를 심는다(아래).
// 63차: `__test_compute_targets {day}`가 compute_targets 결과를 그대로 돌려준다.
// `__test_drive_paths`가 FakeDrive 파일 전체 경로를 돌려준다(e2e가 어느 배치에 놓였는지 본다). {live: true}면 휴지통 것은 뺀다(21차).
// 모든 데이터는 메모리(PGlite)에만, 끄면 사라진다.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHandler } from '../supabase/functions/upload-session/handler.ts';
import { makeDriveStorage } from '../supabase/functions/upload-session/drive.ts';
import { makePinEntry } from '../supabase/functions/upload-session/auth.ts';
import { riyadhToday } from '../supabase/functions/upload-session/validate.ts';
import { makePg } from '../supabase/functions/upload-session/test/pg.ts';
import { FakeDrive } from '../supabase/functions/upload-session/test/fake_drive.ts';
import { ROOT, SYSTEM_MOVED } from '../supabase/functions/upload-session/paths.ts';
import { FakeSheets } from '../supabase/functions/upload-session/test/fake_sheets.ts';
import { env as testEnv } from '../supabase/functions/upload-session/test/helpers.ts';
import { readPolygons } from '../web/js/lib/shp.js';
import { importPlan } from '../web/js/lib/importplan.js';
import { readLinkShp } from '../web/js/lib/linkmatch.js';
import { meshMainUnits } from '../web/js/lib/mainroad.js';
import { withGrades, alleyGradeSet } from '../web/js/ui/city_import.js';
import { boundaryTxt } from '../web/js/lib/mapgeo.js';

const PORT = Number(process.env.PORT) || 8787; // 9차: 다른 작업 폴더의 e2e와 동시에 돌릴 때 PORT로
const ORIGIN = `http://127.0.0.1:${PORT}`;
// 41차: WEB_ROOT = 다른 web/ 폴더(속도 비교 scripts/perf_b41.mjs가 main 스냅숏과 나란히 띄운다). 구분자로 끝나게.
const WEB = process.env.WEB_ROOT ? join(process.env.WEB_ROOT, '/') : fileURLToPath(new URL('../web/', import.meta.url));
const FIXTURES = new URL('../web/js/lib/fixtures/', import.meta.url);
const FAKE_GMAPS = new URL('./fake_gmaps.js', import.meta.url);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

// Plan 4 T9: GitHub 계산 dispatch는 가짜 — 받기만 하고 204(러너는 안 돈다, run은 queued로 남는다).
const env = { ...testEnv(), APP_ORIGINS: ORIGIN, GITHUB_REPO: 'dev/fake', GITHUB_TOKEN: 'dev' }; // TOKEN_SECRET = 테스트 값(46자)
const drive = new FakeDrive();
if (process.env.DRIVE_LAYOUT === 'old') {
  drive.seedFolder('old-root', ROOT, 'root');
  for (const x of SYSTEM_MOVED) drive.seedFolder(`old-${x}`, x, 'old-root');
}
// 6차 D: [시트에서 도시 만들기] e2e용 익명 탭 하나(실제 리야드 시트와 같은 모양: 요약 블록·라벨 행·
// SRC_FILE 행·오른쪽 일일 표, 날짜 칸 글자 메모 1개). 이름은 dev_server 사용자(김봉근·이광수).
const SHEET_TABS = {
  '시트완료시 현황': [
    ['K', '전체 연장'],
    ['3', '6.5'],
    ['NO', '바운더리', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '비고', '일자', '김봉근', '이광수'],
    ['NO', 'SRC_FILE', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '', '2026-09-16(수)', '97', '12'],
    ['1', 'SC_000', '김봉근', '1.5', '완료', '2026. 9. 16', '2026. 9. 17', '', '2026-09-17(목)', '30'],
    ['2', 'SC_001', '이광수', '2.0', '완료', '2026. 9. 16', '군사지역', '', '2026-09-18(금)', '', '40'],
    ['3', 'SC_002', 'LEE', '3.0', '완료', '2026. 9. 18', '2026. 9. 18'],
  ],
  '다른 탭': [['메모']],
  // 11차 B [시트 업로드] e2e용 — 테스트시의 기존 탭(익명, 리야드 모양: 비고 '사람 메모'·M열 SQL 헬퍼·표 아래 잔여 라벨 G5).
  // 날짜는 시드 daily_km(어제·그제·사흘 전)에 맞춘다: 사흘 전 배준호 15.2는 이미 같은 값, 그제 줄은 빈 칸, 어제 줄은 없음.
  '테스트시 V1': [
    ['K', '전체 연장', '', '', '', '', '', '', '', '', '', '', ''],
    ['NO', '바운더리', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '비고', '일자', '김봉근', '배준호', '', ''],
    ['NO', 'SRC_FILE', '조사자', '연장(km)', '조사관리', '조사시작일', '조사완료일', '', dayBefore(riyadhToday(new Date()), 3), '', '15.2', '', '"SRC_FILE" in ('],
    ['1', 'ZD_001', '김봉근', '0.1', '진행예정', '', '', '사람 메모', dayBefore(riyadhToday(new Date()), 2), '', '', '', "'ZD_001'"],
    ['', '', '', '', '', '', '조사완료일', '', '', '', '', '', ')'],
  ],
};
// '기존탭' = "다른 탭은 그대로"를 보는 탭.
const sheets = new FakeSheets('11Kv_1MlfTgpPpQ2vJRq_TsHYbaz4ZWA7Aw8Cch2p7kg', drive.fetch, { 기존탭: [['손대면 안 됨']], ...SHEET_TABS }); // 마이그레이션 기본 sheet_id
const pg = await makePg(sheets.fetch);
// 10차: 가짜 웹훅 받는 곳 — https://hooks.test/… 로 온 POST를 모아 두고(__test_webhook_hits) 200. '/fail'로 끝나면 500.
const webhookHits = [];
const githubDispatches = []; // 32차: 보낸 repository_dispatch 본문({event_type, client_payload}) — __test_github_dispatches
const fakeGithub = (url, init) => {
  const u = String(url);
  if (u.startsWith('https://api.github.com/')) {
    try {
      githubDispatches.push(JSON.parse(String(init?.body)));
    } catch {}
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  if (u.startsWith('https://hooks.test/')) {
    webhookHits.push({ url: u, event: new Headers(init?.headers).get('X-KSA-Event'), body: String(init?.body) });
    return Promise.resolve(new Response('ok', { status: u.endsWith('/fail') ? 500 : 200 }));
  }
  return pg.fetch(url, init);
};
const handler = makeHandler(env, fakeGithub, () => new Date(), (...a) => console.error(...a));

async function rpc(fn, args) {
  const keys = Object.keys(args);
  const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as v`;
  const [{ v }] = await pg.query(sql, keys.map((k) => args[k]));
  return v;
}

function dayBefore(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

async function seed() {
  await pg.query(
    `insert into users (name, pin_entry, is_admin, is_surveyor, is_owner) values
       ($1, $2, true, true, false), ($3, $4, false, true, false), ($5, $6, false, true, false), ($7, $8, true, false, false)`,
    ['배준호', await makePinEntry('0000'), '김봉근', await makePinEntry('1111'), '이광수', await makePinEntry('9999'), '부관리자', await makePinEntry('3333')],
  );
  // 운영과 같은 모양(docs/deploy-b6.md): 소유자는 숨은 admin. 배준호는 관리자로 남겨 둔다 — 그를 쓰는 화면 e2e 대부분이
  // 소유자가 아니어도 되는 관리자 동작이라(소유자 전용 e2e만 admin으로 옮김).
  await pg.query("insert into users (name, pin_entry, is_admin, is_surveyor, is_owner, hidden) values ('admin', $1, true, false, true, true)", [await makePinEntry('9999')]);
  // 43차: 개발·e2e는 휴무일 없음(운영 기본은 일·월) — 실행하는 요일에 따라 오늘 카드·날짜 제목이 바뀌지 않게. 휴무 화면은 b43 e2e가 직접 켠다.
  await pg.query(`update settings set value = '{"weekly": [], "dates": []}' where key = 'holidays'`);

  const { id: city } = await rpc('app_city_create', { p_actor: '배준호', p_name: '테스트시' });
  const fx = (name) => {
    const b = readFileSync(new URL(name, FIXTURES));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  // R27: 골목길 등급도 city_import.js와 같은 규칙(withGrades + alleyGradeSet) — 이 도시는 아래에서 메인 칸을
  // 실제로 만드니(mainResult.units) 골목 등급에서 메인 등급(1·2·3)을 뺀다(ZD_001 193→57 m, ZD_002 9501→1500 m).
  const mainResult = meshMainUnits(fx('mainmesh.shp'), fx('mainmesh.dbf'), ['Jeddah'], readLinkShp(fx('mainlink.shp'), fx('mainlink.dbf')), [1, 2, 3]);
  const alleyLinks = withGrades(readLinkShp(fx('link.shp'), fx('link.dbf')), alleyGradeSet(mainResult, [1, 2, 3]));
  const plan = importPlan({
    shpRows: readPolygons(fx('bnd.shp'), fx('bnd.dbf')).rows,
    txts: new Map([['ZD_001', readFileSync(new URL('ZD_001.txt', FIXTURES), 'utf8')], ['ZD_002', readFileSync(new URL('ZD_002.txt', FIXTURES), 'utf8')]]),
    linkLengths: null,
    links: alleyLinks,
    existing: [],
  });
  const rows = plan.rows.map(({ bid, polygon, link_count, length_m }) => ({ bid, polygon, link_count, length_m }));
  await rpc('app_boundaries_upsert', { p_actor: '배준호', p_city: city, p_rows: JSON.stringify(rows) });
  const { units } = mainResult;
  await rpc('app_boundaries_upsert', { p_actor: '배준호', p_city: city, p_rows: JSON.stringify(units) });
  await pg.query("update boundaries set assignee = '김봉근', week = 1 where city_id = $1 and bid = 'M-9978-7170-14'", [city]);
  // 5차 B: 지도가 도시를 열면 그 도시 링크 SHP를 Drive에서 바로 받는다 — 가져오기 때 올린 것처럼 link.* 를 심어 둔다.
  const linkDir = await makeDriveStorage(env, drive.fetch).ensurePath(['KSA_조사관리', '네트워크_링크', '테스트시']);
  for (const ext of ['shp', 'shx', 'dbf']) drive.seedFile(`seed-link-${ext}`, `link.${ext}`, linkDir, { bytes: new Uint8Array(fx(`link.${ext}`)) });
  // 현황 [txt] 내려받기: 가져오기 때 올린 것처럼 ZD_001.txt만 골목 txt 폴더에(ZD_002는 txt 없음 — 버튼 꺼짐 확인용).
  const txtDir = await makeDriveStorage(env, drive.fetch).ensurePath(['KSA_조사관리', '조사구역_바운더리', '테스트시', 'txt']);
  drive.seedFile('seed-txt-zd001', 'ZD_001.txt', txtDir, { bytes: new Uint8Array(fx('ZD_001.txt')) });
  const total = rows.reduce((s, r) => s + r.length_m, 0);
  await rpc('app_city_set_total', { p_actor: '배준호', p_city: city, p_total_m: total, p_src: '메시' });

  // 화면 작업(Task 15~)용 상태: ZD_001 = 김봉근 진행중(이틀 전 시작), ZD_002 = 배준호 진행예정.
  // 오늘 제출: 김봉근 완료(rst 2개), 이광수 완료인데 rst 0개('rst 없음' 경고), 배준호는 아직(미완료). 일일 km: 지난 사흘.
  const today = riyadhToday(new Date());
  await pg.query("update boundaries set assignee = '김봉근', status_auto = '진행중', start_auto = $2, start_flag = '자동' where city_id = $1 and bid = 'ZD_001'", [city, dayBefore(today, 2)]);
  await pg.query("update boundaries set assignee = '배준호' where city_id = $1 and bid = 'ZD_002'", [city]);
  await pg.query("insert into submissions (day, name, state, rst_files) values ($1, '김봉근', '완료', 2), ($1, '이광수', '완료', 0)", [today]);
  await pg.query(
    `insert into daily_km (city_id, day, name, km, source) values
       ($1, $2, '김봉근', 12.4, '자동'), ($1, $2, '배준호', 8.1, '자동'),
       ($1, $3, '김봉근', 9.7, '자동'), ($1, $4, '배준호', 15.2, '시트')`,
    [city, dayBefore(today, 1), dayBefore(today, 2), dayBefore(today, 3)],
  );
  // Plan 4 T9: 어제 계산 결과(일일 조사 완료 현황 — 오늘은 일부러 없음 = '아직 계산 전입니다').
  await pg.query(
    `insert into daily_done (city_id, day, name, done_m, done_boundaries) values ($1, $2, '김봉근', 1234, 2), ($1, $2, '배준호', 800, 0)`,
    [city, dayBefore(today, 1)],
  );
}

function failSet(referer) {
  try {
    return new Set((new URL(referer).searchParams.get('fail') ?? '').split(',').filter(Boolean));
  } catch {
    return new Set();
  }
}

function gmapsFlag(referer) {
  try {
    return new URL(referer).searchParams.get('gmaps');
  } catch {
    return null;
  }
}

function emptyCitiesFlag(referer) {
  try {
    return new URL(referer).searchParams.get('empty_city') === '1';
  } catch {
    return false;
  }
}

const CHUNK_HEADERS = ['x-action', 'x-upload-url', 'x-chunk-start', 'x-total-size'];
const failedOnce = new Map(); // target → 500으로 막은 횟수
const hardFailed = new Map();
const corruptedOnce = new Set();
const lostOnce = new Set();
let mismatchedOnce = false;
let newMissingOnce = false; // 44차 리뷰 R1-I1
let addOnlyLost = false;

async function api(req, res, body) {
  const referer = req.headers.referer ?? '';
  let action = req.headers['x-action'];
  let reqBody = {};
  if (!action) {
    try {
      reqBody = JSON.parse(body.toString('utf8'));
      action = reqBody.action;
    } catch {}
  }

  if (action === '__test_reset_submission' && typeof reqBody.name === 'string') {
    await pg.query('delete from submissions where day = $1 and name = $2', [riyadhToday(new Date()), reqBody.name]);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }

  // Task 16 e2e용: [오늘 완료] 토글은 cities.last_processed_day를 보는데, 그건 Plan 4 engine_record만 채운다
  // (실제 app_* 액션엔 없음). 테스트가 그 날짜를 직접 심어 토글을 켤 수 있는 상태로 만든다.
  if (action === '__test_set_last_processed_day' && typeof reqBody.city_id === 'number' && typeof reqBody.day === 'string') {
    await pg.query('update cities set last_processed_day = $2 where id = $1', [reqBody.city_id, reqBody.day]);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }

  // Plan 4 T2b e2e용: 계산(compute_record)만 채우는 done_m·done_rk4_m을 직접 심는다(상태 고르기 → RK4만 남김 확인).
  // 45차: `__test_counted {city_id, rows: [{kind, link_idx, first_day}]}` — 그 도시 센 링크를 이 행들로 바꾼다(지도 [일일 현황] e2e).
  if (action === '__test_counted' && typeof reqBody.city_id === 'number' && Array.isArray(reqBody.rows)) {
    await pg.query('delete from counted_links where city_id = $1', [reqBody.city_id]);
    for (const r of reqBody.rows) {
      await pg.query("insert into counted_links (city_id, kind, link_idx, bid, first_day, reason) values ($1, $2, $3, 'E2E', $4, 'rst')",
        [reqBody.city_id, r.kind, r.link_idx, r.first_day]);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }
  if (action === '__test_set_done' && typeof reqBody.city_id === 'number' && typeof reqBody.bid === 'string'
      && typeof reqBody.done_m === 'number' && typeof reqBody.done_rk4_m === 'number') {
    await pg.query('update boundaries set done_m = $3, done_rk4_m = $4 where city_id = $1 and bid = $2',
      [reqBody.city_id, reqBody.bid, reqBody.done_m, reqBody.done_rk4_m]);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }

  // Plan 4 T4 e2e용: KSA 도로망을 올린 뒤 도시 network_md5가 _link.dat md5로 찼는지(화면엔 안 나오는 값).
  if (action === '__test_city_network_md5' && typeof reqBody.name === 'string') {
    const [row] = await pg.query('select network_md5 from cities where name = $1', [reqBody.name]);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ network_md5: row?.network_md5 ?? null }));
    return;
  }

  // Plan 4 T9 e2e용: 계산 run 하나를 맨 뒤(= 마지막 계산)로 심는다 — 러너가 dev에선 안 돌아서. ok·failed는 지금 끝난 run,
  // queued는 age_min분 전에 요청하고 아직 안 끝난 run(30분 넘게 멈춘 요청 e2e용).
  if (action === '__test_add_run' && ['ok', 'failed', 'queued'].includes(reqBody.status) && typeof reqBody.day === 'string') {
    const queued = reqBody.status === 'queued';
    await pg.query(
      `insert into compute_runs (day, reason, status, requested_at, finished_at, warnings, error)
       values ($1, 'manual', $2, now() - make_interval(mins => $5), case when $6 then null else now() end, $3::jsonb, $4)`,
      [reqBody.day, reqBody.status, JSON.stringify(reqBody.warnings ?? []), reqBody.error ?? null, Number(reqBody.age_min ?? 0), queued],
    );
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }
  // 16차 e2e용: 안 끝난(queued·running) run을 전부 failed로 닫는다 — dev엔 러너가 없어 앞 시나리오의 run이 3시간 동안
  // 바운더리 편집을 막는다(compute_running).
  if (action === '__test_close_runs') {
    await pg.query("update compute_runs set status = 'failed', finished_at = now() where status in ('queued', 'running')");
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }
  // 101차 e2e용: 그 날 기준 바운더리 상태 찍기(러너가 계산 뒤 부르는 compute_snapshot_day) · 지난 날 제출 한 줄.
  if (action === '__test_snapshot' && typeof reqBody.city_id === 'number' && typeof reqBody.day === 'string') {
    await pg.query('select compute_snapshot_day($1, $2)', [reqBody.city_id, reqBody.day]);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }
  if (action === '__test_add_submission' && typeof reqBody.day === 'string' && typeof reqBody.name === 'string') {
    await pg.query(`insert into submissions (day, name, state, rst_files) values ($1, $2, $3, 0)
                    on conflict (day, name) do update set state = excluded.state`, [reqBody.day, reqBody.name, reqBody.state ?? '완료']);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }
  // 6차 A e2e용: 대시보드 14일 밖 지난 날의 계산 결과 한 줄(지난 날 일일 완료 현황).
  if (action === '__test_add_daily_done' && typeof reqBody.city_id === 'number' && typeof reqBody.day === 'string') {
    await pg.query(
      `insert into daily_done (city_id, day, name, done_m, done_boundaries, main_m, rk4_m, alley_m) values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (city_id, day, name) do update set done_m = excluded.done_m, done_boundaries = excluded.done_boundaries,
         main_m = excluded.main_m, rk4_m = excluded.rk4_m, alley_m = excluded.alley_m`,
      [reqBody.city_id, reqBody.day, reqBody.name, reqBody.done_m, reqBody.done_boundaries,
       reqBody.main_m ?? null, reqBody.rk4_m ?? null, reqBody.alley_m ?? null], // 37차: 3구분(없으면 구분 없음)
    );
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }
  // 30차 e2e용: 오늘 ETC 병합 상태를 직접 심는다(dev엔 러너가 없다). status null = 행 지우기. bytes(숫자 배열)를 주면
  // Drive ETC/ETC_병합/{오늘}_ETC/etc.db로 둔다(그 날 [ETC 내려받기]가 받는 파일).
  if (action === '__test_etc_merge') {
    const today = riyadhToday(new Date());
    await pg.query('delete from etc_merges where day = $1', [today]);
    if (reqBody.status) {
      await pg.query(
        `insert into etc_merges (day, status, error, files, size, requested_at, started_at, finished_at)
         values ($1, $2, $3, $4, $5, now() - make_interval(mins => $6), now() - make_interval(mins => $6), now())`,
        [today, reqBody.status, reqBody.error ?? null, reqBody.files ?? null, Array.isArray(reqBody.bytes) ? reqBody.bytes.length : null,
          Number(reqBody.age_min ?? 0)],
      );
    }
    if (Array.isArray(reqBody.bytes)) {
      const dir = await makeDriveStorage(env, drive.fetch).ensurePath(['KSA_조사관리', 'ETC', 'ETC_병합', `${today.replaceAll('-', '')}_ETC`]);
      drive.seedFile('seed-etc-merged', 'etc.db', dir, { bytes: Uint8Array.from(reqBody.bytes) });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }
  // 32차: 지금까지 보낸 GitHub dispatch 본문 + etc_merges 행(날짜·상태) — 이전 ETC 들여오기 e2e가 병합 요청 순서를 본다.
  // 34차: `__test_control_info {days?: [{day, count, status?, bytes?, error?, finished_at?}], run?: {status, error?} | null, ammana?: [{value, count}]}`
  // — 테스트시의 통제정보 행(·zip)을 심는다
  // (dev엔 러너가 없다). days·run을 주면 지우고 다시. 응답 {par} = 저장된 PAR(e2e가 [설정] 저장을 확인 — dev 전용, 운영 액션엔 없음).
  if (action === '__test_control_info') {
    if (reqBody.days || reqBody.run !== undefined) {
      await pg.query('delete from control_info');
      await pg.query('delete from control_info_runs');
    }
    const [{ id }] = await pg.query("select id from cities where name = '테스트시'");
    for (const d of reqBody.days ?? []) {
      const dday = d.day.replaceAll('-', '');
      const name = `테스트시_공사구간_${dday}.zip`;
      const bytes = Uint8Array.from(d.bytes ?? [80, 75, 5, 6, ...new Array(18).fill(0)]);
      const fid = `seed-ci-${dday}`;
      if ((d.status ?? '완료') === '완료') drive.seedFile(fid, name, 'root', { bytes });
      await pg.query(
        `insert into control_info (day, city_id, status, count, file_name, file_id, size, error, finished_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::timestamptz, now()))`,
        [...((d.status ?? '완료') === '완료' ? [d.day, id, '완료', d.count, name, fid, bytes.length] : [d.day, id, d.status, d.count ?? 0, null, null, null]),
          d.error ?? null, d.finished_at ?? null],
      );
    }
    // 39차: ammana = [{value, count}] — 러너가 남기는 아마나 목록([도시 설정] 고르기)
    if (reqBody.ammana) await pg.query('select control_info_ammana_record($1::date, $2::jsonb)', [riyadhToday(new Date()), JSON.stringify(reqBody.ammana)]);
    if (reqBody.run) {
      await pg.query('insert into control_info_runs (day, status, error, finished_at) values ($1, $2, $3, now())',
        [riyadhToday(new Date()), reqBody.run.status, reqBody.run.error ?? null]);
    }
    const [par] = await pg.query('select url from control_info_par');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ par: par?.url ?? null }));
    return;
  }

  if (action === '__test_github_dispatches') {
    const etc = await pg.query("select day::text as day, status from etc_merges order by day");
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ dispatches: githubDispatches, etc_merges: etc }));
    return;
  }
  // 63차: `__test_compute_targets {day}` — 러너가 받는 compute_targets 그대로(메인 링크 묶음 link_idx가 엔진에 가는지 e2e가 본다)
  if (action === '__test_compute_targets' && typeof reqBody.day === 'string') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(await rpc('compute_targets', { p_day: reqBody.day })));
    return;
  }
  if (action === '__test_drive_paths') {
    const pathOf = (f) => (f ? [...pathOf(drive.files.get(f.parent)), f.name] : []);
    const paths = [...drive.files.values()].filter((f) => f.mimeType !== 'application/vnd.google-apps.folder' && !(reqBody.live && f.trashed)).map((f) => pathOf(f).join('/'));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(paths.sort()));
    return;
  }
  // 88차: `__test_txt_auto {bid, lines?, text?, drop?}` — 계산 엔진(ci/compute.py auto_txts)이 올린 것처럼 테스트시 txt_auto/{txtName}을 심는다:
  // lines = [SelectedLinkOffsets] 줄들(앞부분은 지금 DB 폴리곤으로 boundaryTxt — 엔진과 글자까지 같은 규칙), text = 그대로(낡은 txt), drop = 지우기.
  if (action === '__test_txt_auto' && typeof reqBody.bid === 'string') {
    const [b] = (await pg.query("select b.kind, b.polygon from boundaries b join cities c on c.id = b.city_id where c.name = '테스트시' and b.bid = $1", [reqBody.bid]));
    const main = b?.kind === 'main';
    const id = `seed-auto-${reqBody.bid}`;
    drive.files.delete(id);
    if (!reqBody.drop && b) {
      const dir = await makeDriveStorage(env, drive.fetch).ensurePath([ROOT, '조사구역_바운더리', '테스트시', ...(main ? ['메인도로'] : []), 'txt_auto']);
      const text = reqBody.text ?? `${boundaryTxt(typeof b.polygon === 'string' ? JSON.parse(b.polygon) : b.polygon)}[SelectedLinkOffsets]\r\n${reqBody.lines.join('\r\n')}\r\n`;
      drive.seedFile(id, `${main ? reqBody.bid.replace(/^M-/, '') : reqBody.bid}.txt`, dir, { bytes: new TextEncoder().encode(text) });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: !!b }));
    return;
  }
  // 21차: 링크 경량 파일 e2e — drop = Drive의 .ksl 전부 지우기(29차: drop_city = 그 도시 폴더 것만), tail(bool) = 테스트시 link.dbf 끝에 0x1a 한 바이트(원본 md5가 바뀜 = 경량 낡음)/원래대로.
  if (action === '__test_link_compact') {
    if (reqBody.drop) for (const [id, f] of [...drive.files]) if (f.name.endsWith('.ksl')) drive.files.delete(id);
    if (typeof reqBody.drop_city === 'string') for (const [id, f] of [...drive.files]) if (f.name.endsWith('.ksl') && drive.files.get(f.parent)?.name === reqBody.drop_city) drive.files.delete(id);
    if (typeof reqBody.tail === 'boolean') {
      const raw = new Uint8Array(readFileSync(new URL('link.dbf', FIXTURES)));
      drive.seedFile('seed-link-dbf', 'link.dbf', drive.files.get('seed-link-dbf').parent, { bytes: reqBody.tail ? Uint8Array.from([...raw, 0x1a]) : raw });
    }
    // 29차: copy_to = 그 도시 네트워크_링크/{도시}/에 테스트시와 같은 link.* 를 심는다([전체] '전체 도시' e2e — 두 도시 링크).
    if (typeof reqBody.copy_to === 'string') {
      const dir = await makeDriveStorage(env, drive.fetch).ensurePath(['KSA_조사관리', '네트워크_링크', reqBody.copy_to]);
      for (const ext of ['shp', 'shx', 'dbf']) drive.seedFile(`seed-copy-${reqBody.copy_to}-${ext}`, `link.${ext}`, dir, { bytes: new Uint8Array(readFileSync(new URL(`link.${ext}`, FIXTURES))) });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }
  if (action === '__test_webhook_hits') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(webhookHits));
    return;
  }
  // 시트 업로드 e2e용: FakeSheets 탭 이름 → 값.
  if (action === '__test_sheet_tabs') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(Object.fromEntries([...sheets.tabs].map(([t, v]) => [t, v.values]))));
    return;
  }
  // `/?fail=github_not_configured` — compute_request를 GitHub 설정 전처럼 503으로.
  if (action === 'compute_request' && failSet(referer).has('github_not_configured')) {
    res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"github_not_configured"}');
    return;
  }

  // Plan 4 T4 리뷰 I1 e2e: 첫 network_ksa_finish를 409 network_mismatch로(확인 뒤 Drive가 바뀐 경우) — [이어서 하기]가
  // 파일 단계(Drive 확인)부터 다시 도는지.
  if (action === 'network_ksa_finish' && failSet(referer).has('network_mismatch_once') && !mismatchedOnce) {
    mismatchedOnce = true;
    res.writeHead(409, { 'Content-Type': 'application/json' }).end('{"error":"network_mismatch"}');
    return;
  }

  // 44차 리뷰 R1-I1 e2e: `?fail=new_missing_once` — 첫 boundaries_overwrite를 확정 전 409 new_missing으로(겹친 다른 덮어쓰기가
  // 새 파일을 치운 경우). 화면이 파일 단계부터 다시 올리고 두 번째 확정이 되는지.
  if (action === 'boundaries_overwrite' && failSet(referer).has('new_missing_once') && !newMissingOnce) {
    newMissingOnce = true;
    res.writeHead(409, { 'Content-Type': 'application/json' }).end('{"error":"new_missing"}');
    return;
  }

  // 24차 e2e: `?fail=no_add_only` — 옛 Edge처럼 boundaries_add_only를 모르는 action(400 bad_request)으로.
  if (action === 'boundaries_add_only' && failSet(referer).has('no_add_only')) {
    res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"bad_request"}');
    return;
  }

  if (failSet(referer).has(action)) {
    res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"internal"}');
    return;
  }

  let lose = false;
  if (action === 'asset_chunk') {
    const fails = failSet(referer);
    let target = null;
    try {
      target = new URL(req.headers['x-upload-url']).searchParams.get('target'); // 새 주소를 받아도 파일 id로 센다
    } catch {}
    const start = Number(req.headers['x-chunk-start']);
    const block = (counts, n) => {
      if ((counts.get(target) ?? 0) >= n) return false;
      counts.set(target, (counts.get(target) ?? 0) + 1);
      return true;
    };
    if ((fails.has('upload_once') && block(failedOnce, 3)) || (fails.has('chunk_fail_hard') && start > 0 && block(hardFailed, 3))) {
      return res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"internal"}');
    }
    if (fails.has('corrupt_once') && !corruptedOnce.has(target) && body.length) {
      corruptedOnce.add(target);
      body = Buffer.from(body);
      body[body.length - 1] ^= 0xff;
    }
    if (fails.has('chunk_lost_once') && !lostOnce.has(target) && start > 0) {
      lostOnce.add(target);
      lose = true;
    }
  }

  // 24차 e2e: `?fail=add_only_lost_once` — 첫 (빈 것 아닌) boundaries_add_only는 서버가 넣지만 응답을 500으로([이어서 하기] 문구).
  if (action === 'boundaries_add_only' && failSet(referer).has('add_only_lost_once') && !addOnlyLost && reqBody.rows?.length) {
    addOnlyLost = true;
    lose = true;
  }

  const headers = {};
  for (const h of ['authorization', 'content-type', 'origin', ...CHUNK_HEADERS]) if (req.headers[h]) headers[h] = req.headers[h];
  const r = await handler(new Request(`${ORIGIN}/api`, { method: req.method, headers, body: req.method === 'POST' ? body : undefined }));
  if (lose) return res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"internal"}');
  const outHeaders = Object.fromEntries(r.headers);
  let buf = Buffer.from(await r.arrayBuffer());
  if (r.status === 200 && action === 'dashboard' && emptyCitiesFlag(referer)) {
    const data = JSON.parse(buf.toString('utf8'));
    buf = Buffer.from(JSON.stringify({
      ...data, cities: [], city_id: null, last_processed_day: null, total_m: null, total_src: null,
      assign_defaults: null, sheet_imported_at: null, period_from: null, period_to: null, locals: [],
      surveyors: [], submissions: [], boundaries: [], daily: [],
    }));
    outHeaders['content-length'] = String(buf.length);
  }
  const gmaps = gmapsFlag(referer);
  if (r.status === 200 && action === 'map_settings' && gmaps) {
    buf = Buffer.from(JSON.stringify({ ...JSON.parse(buf.toString('utf8')), maps_api_key: gmaps }));
    outHeaders['content-length'] = String(buf.length);
  }
  res.writeHead(r.status, outHeaders).end(buf);
}

// 10차 외부 조회 API(GET /api/v1/…) — 그대로 handler로.
async function apiV1(req, res) {
  const headers = req.headers.authorization ? { authorization: req.headers.authorization } : {};
  const r = await handler(new Request(`${ORIGIN}${req.url}`, { method: req.method, headers }));
  res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
}

async function staticFile(req, res) {
  const path = decodeURIComponent(new URL(req.url, ORIGIN).pathname);
  // 9차 `/?gmaps=real`(진짜 구글 회귀 e2e — 스크립트 요청의 Referer = 페이지 주소): 키를 떼고 진짜 라이브러리로 보낸다.
  // 키가 없으면 구글은 '개발용' 워터마크로 그린다(가짜 키를 붙이면 gm_authFailure → Leaflet으로 빠져 진짜 렌더를 못 본다).
  if (path === '/__fake_gmaps.js') {
    if (gmapsFlag(req.headers.referer) === 'real') {
      const q = new URL(req.url, ORIGIN).searchParams;
      q.delete('key');
      return res.writeHead(302, { Location: `https://maps.googleapis.com/maps/api/js?${q}` }).end();
    }
    return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }).end(await readFile(FAKE_GMAPS));
  }
  const file = normalize(join(WEB, path.endsWith('/') ? path + 'index.html' : path));
  if (!file.startsWith(WEB)) return res.writeHead(403).end(); // WEB은 구분자로 끝난다
  try {
    let data = await readFile(file);
    if (file === join(WEB, 'js', 'config.js')) {
      data = data.toString('utf8').replace(/^export const API_URL = .*$/m, "export const API_URL = '/api';");
      if (process.env.RETRY_MS) data = data.replace(/^export const UPLOAD_RETRY_MS = .*$/m, `export const UPLOAD_RETRY_MS = ${JSON.stringify(process.env.RETRY_MS.split(',').map(Number))};`);
      data = data.replace(/^export const GMAPS_URL = .*$/m, "export const GMAPS_URL = '/__fake_gmaps.js';");
      if (process.env.CHUNK_BYTES) data = data.replace(/^export const UPLOAD_CHUNK_BYTES = .*$/m, `export const UPLOAD_CHUNK_BYTES = ${Number(process.env.CHUNK_BYTES)};`);
    }
    // 41차: GZIP=1 — 운영(Cloudflare Pages)처럼 글 파일을 압축해 보낸다(scripts/perf_b41.mjs 바이트 비교용)
    if (process.env.GZIP && /gzip/.test(req.headers['accept-encoding'] ?? '') && /\.(js|css|html|mjs)$/.test(file)) {
      return res.writeHead(200, { 'Content-Type': `${TYPES[extname(file)] ?? 'application/octet-stream'}; charset=utf-8`, 'Cache-Control': 'no-store', 'Content-Encoding': 'gzip' }).end(gzipSync(data));
    }
    res.writeHead(200, { 'Content-Type': `${TYPES[extname(file)] ?? 'application/octet-stream'}; charset=utf-8`, 'Cache-Control': 'no-store' }).end(data);
  } catch {
    res.writeHead(404).end();
  }
}

await seed();
createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const path = new URL(req.url, ORIGIN).pathname;
    const body = Buffer.concat(chunks);
    const route = path === '/api' ? api(req, res, body) : path.startsWith('/api/v1/') ? apiV1(req, res) : staticFile(req, res);
    route.catch((err) => {
      console.error('dev_server', err);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
}).listen(PORT, '127.0.0.1', () => console.log(`ready ${ORIGIN}`));
