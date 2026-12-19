// 12-16 텔레그램 비서 도구: 읽기 도구는 upload-session 액션을 그 사람 이름으로 그대로 부르고(권한은 SQL이 본다),
// 명령 도구는 실행하지 않고 확인 글(pending)만 만든다 — 실제 실행은 사람이 "예"라고 한 뒤 runCommand.
import { APP_ACTIONS, type AppCtx } from '../upload-session/actions/app.ts';
import { N1_ACTIONS } from '../upload-session/actions/n1.ts';
import { ETC_MERGE_ACTIONS } from '../upload-session/etc_merge.ts';
import { CONTROL_INFO_ACTIONS } from '../upload-session/control_info.ts';
import { shpZipName } from '../upload-session/actions/download.ts';
import { sendDocument } from './tg.ts';

const TG_FILE_MAX = 49 * 1024 * 1024; // 텔레그램 봇 sendDocument 상한 50MB
import { makeDb } from '../upload-session/db.ts';
import { dispatchGithub } from '../upload-session/compute.ts';
import { makeDriveStorage } from '../upload-session/drive.ts';
import { HttpError } from '../upload-session/errors.ts';
import type { Env } from '../upload-session/auth.ts';
import type { FetchFn, Logger } from '../upload-session/google_token.ts';
import { readQuery, readSchema, type Begin } from './reader.ts';
import type { Pending, BotUser } from './handler.ts';
import type { BotEnv } from './tg.ts';
import { DOCS } from './docs.gen.ts';
import { cityReport, km2, type CityDash, type DoneRow } from './report.ts';
import { riyadhToday } from '../upload-session/validate.ts';

type Schema = Record<string, unknown>;
export type ToolDef = { name: string; description: string; input_schema: Schema };

const DAY = { type: 'string', description: 'YYYY-MM-DD (리야드 날짜)' };
const obj = (props: Schema = {}, required: string[] = []): Schema => ({ type: 'object', properties: props, required, additionalProperties: false });

export const READ_TOOLS: ToolDef[] = [
  // 12-17(사용자 「대시보드 등 전체 데이터를 못 읽어」): 웹 대시보드가 받는 것과 같은 값(폴리곤 빼고) — 진행률·바운더리 상태는 이걸 먼저
  { name: 'overview', description: '웹 대시보드 [전체] 탭과 같은 값 — 모든 도시의 KPI(총 연장·완료 연장·진행률)와 바운더리 목록. 도시 id·이름도 여기서 안다', input_schema: obj() },
  { name: 'dashboard', description: '웹 대시보드 도시 화면과 같은 값 — 그 도시의 바운더리(상태·담당·연장·완료 연장·시작/완료일·주차), 조사자, 날짜별 완료(daily·daily_done), 마지막 계산, 조사 기간, 휴무',
    input_schema: obj({ city_id: { type: 'integer' } }, ['city_id']) },
  // 12-17(사용자 「연장은 위클리 계산법으로 통일 · 오늘 실적은 …」): 연장·진행률·실적은 코드가 계산(report.ts) — 비서는 그대로 옮긴다
  { name: 'report', description: '연장·진행률·그날 실적(위클리 계산법, km 소수 2자리) — 도시 하나 또는 city_id 없이 전 도시. 누적(메인도로·골목길·완료·총연장·진행률)과 그날(메인도로·골목길·조사자별·완료 구역), computed false면 그날 매일 계산 전',
    input_schema: obj({ city_id: { type: 'integer' }, day: DAY }) },
  { name: 'docs', description: '업무 기준 문서 읽기 — 연장(숫자마다 뜻·계산식), 계획(일일 계획·투입 계획표·계획 보기), 바운더리_분배(자동 배분·재분배). 용어·규칙 질문이면 먼저 본다',
    input_schema: obj({ name: { type: 'string', enum: Object.keys(DOCS) } }, ['name']) },
  { name: 'day_status', description: '그날 조사자별 조사DB 제출·올린 시각·rst 수·영상조사DB, 매일 계산·ETC 병합·iWizard 요청 상태(관리자만)', input_schema: obj({ day: DAY }, ['day']) },
  { name: 'iwizard_live', description: 'iWizard 실행기(회사 랩탑)가 살아 있는지, 가장 최근 iWizard 요청과 그 로그', input_schema: obj() },
  { name: 'iwizard_jobs', description: '그날 iWizard 업로드 요청 목록·상태', input_schema: obj({ day: DAY }, ['day']) },
  { name: 'n1_live', description: 'N1 업로드: 요청 받는 업로더가 살아 있는지, 가장 최근 N1 기록(로그 끝부분), 최근 20건', input_schema: obj() },
  { name: 'n1_log', description: 'N1 기록 한 건의 전체 로그', input_schema: obj({ id: { type: 'integer' } }, ['id']) },
  { name: 'failure_log', description: '최근 실패 기록(iWizard·매일 계산·ETC 병합·통제정보·웹훅)', input_schema: obj({ days: { type: 'integer', minimum: 1, maximum: 365 } }) },
  { name: 'db_schema', description: '자유 조회(query)로 볼 수 있는 표와 칸 목록. query 전에 먼저 본다', input_schema: obj() },
  { name: 'query', description: '읽기 전용 SQL(select 한 문장, 최대 500행, 10초). 쓰기·비밀 칸은 DB가 막는다', input_schema: obj({ sql: { type: 'string' } }, ['sql']) },
];

export const COMMAND_TOOLS: ToolDef[] = [
  { name: 'compute_request', description: '그날 매일 계산을 다시 돌린다(실행 전 사람 확인)', input_schema: obj({ day: DAY }, ['day']) },
  { name: 'etc_merge_request', description: 'ETC 병합 요청 — 사람이 버튼으로 날짜를 고른다. 날짜를 모르면 오늘로 부르면 된다', input_schema: obj({ day: DAY }, ['day']) },
  { name: 'iwizard_request', description: 'iWizard 업로드 요청 — 사람이 버튼으로 날짜·올릴 조사자를 고른다. 날짜를 모르면 오늘로, 말한 사람이 있으면 names·videos(영상조사DB)로 미리 체크',
    input_schema: obj({ day: DAY, names: { type: 'array', items: { type: 'string' } }, videos: { type: 'array', items: { type: 'string' } } }, ['day']) },
  { name: 'n1_request', description: 'N1 업로드 요청 — 사람이 버튼으로 날짜를 고른다(날짜를 모르면 오늘로). 사용자 PC 업로더가 가져가 올린다',
    input_schema: obj({ day: DAY, use_r: { type: 'boolean' } }, ['day']) },
  // 12-16(사용자 「N1 멈췄는데 취소를 못해」): 가장 최근 대기·진행 중 요청을 취소(N1은 iWizard 켜기 전, iWizard는 업로드 시작 전까지)
  { name: 'n1_cancel', description: '가장 최근 대기·진행 중인 N1 업로드 요청 취소(iWizard를 켜기 전이면 됨, 실행 전 사람 확인)', input_schema: obj() },
  { name: 'iwizard_cancel', description: '가장 최근 대기·받는 중인 iWizard 업로드 요청 취소(업로드 시작 전이면 됨, 실행 전 사람 확인)', input_schema: obj() },
];
// 12-16(사용자 「위클리 캡쳐해서 보내달라니까 이해를 못하네」): 등록된 사람 누구나 — GitHub 러너가 대시보드 위클리를 찍어 이 방으로(클라우드 저장 없음)
export const WEEKLY_TOOL: ToolDef = { name: 'weekly_shot', description: '대시보드 위클리(주간 보고 지도) 캡처를 텔레그램 사진으로 받는다 — 사람이 버튼으로 날짜·도시·메인도로/골목길을 고른다. 날짜를 모르면 오늘로', input_schema: obj({ day: DAY, city_id: { type: 'integer' } }, ['day']) };
// 12-16(사용자 「텔레그램으로 파일 저장 요청 → 업로더 받는 곳에」): 등록된 사람 누구나 내 PC로, 관리자는 다른 사람 PC로도
export const PC_GET_TOOL: ToolDef = { name: 'pc_get', description: '파일을 업로더 PC(기본 = 요청한 사람 PC)의 받는 곳(또는 말한 폴더)에 저장 — kind: etc(ETC 병합본)·control(통제정보)·shp(iWizard SHP)·weekly(위클리 캡처 이미지). 사람이 버튼으로 마저 고른다. 날짜를 모르면 오늘로',
  input_schema: obj({ day: DAY, kind: { type: 'string', enum: ['etc', 'control', 'shp', 'weekly'] }, target: { type: 'string', description: '받을 PC 주인 이름(관리자만 다른 사람)' }, folder: { type: 'string', description: '저장할 폴더(예: D:\\보고서) — 말했을 때만' }, city_id: { type: 'integer' } }, ['day']) };
// 12-16(사용자 「텔레그램으로 조사db 업로드도 되게 해줘. 본인 컴퓨터에서만」)
export const PC_UPLOAD_TOOL: ToolDef = { name: 'pc_upload', description: '요청한 사람 본인 PC의 업로더가 그날(14일 안) 조사DB를 올린다 — 사람이 버튼으로 날짜를 고른다. 날짜를 모르면 오늘로. 다른 사람 PC는 안 됨', input_schema: obj({ day: DAY }, ['day']) };
const COMMANDS = new Set([...COMMAND_TOOLS.map((t) => t.name), 'weekly_shot', 'pc_get', 'pc_upload']);
export const isCommand = (name: string) => COMMANDS.has(name);

/** 확인 글은 모델이 아니라 코드가 만든다(무엇을 실행하는지 그대로 보이게). */
export function pendingFor(tool: string, args: Record<string, unknown>): Pending {
  const day = String(args.day ?? '');
  const summary = {
    compute_request: `${day} 매일 계산 다시 돌리기`,
    etc_merge_request: `${day} ETC 병합 요청`,
    iwizard_request: `${day} iWizard 업로드 요청` + (Array.isArray(args.names) ? ` — ${[...args.names as string[], ...((args.videos as string[]) ?? []).map((v) => `${v}(영상)`)].join(', ')}` : ' — 그날 조사DB 전원(현장 조사자 빼고)'),
    n1_request: `${day} N1 업로드 요청` + (args.use_r === false ? '(_R 없이)' : ''),
    weekly_shot: `${day} 위클리 캡처`,
    pc_get: `${day} PC로 받기`,
    pc_upload: `${day} 조사DB 올리기`,
    n1_cancel: '가장 최근 N1 요청 취소',
    iwizard_cancel: '가장 최근 iWizard 요청 취소',
  }[tool] ?? tool;
  return { tool, args, summary };
}

const ERR: Record<string, string> = {
  forbidden: '권한이 없습니다(관리자만)', conflict: '이미 대기·진행 중인 요청이 있습니다(iWizard는 그날 같은 조사자가 든 요청이 끝난 뒤 다시)', bad_request: '날짜나 값이 맞지 않습니다',
  github_not_configured: 'GitHub 연결이 설정되지 않았습니다', compute_running: '계산 중입니다 — 끝난 뒤 다시 해 주세요', dispatch_failed: 'GitHub 실행 요청이 실패했습니다',
  not_found: '없습니다', bad_sql: 'select 한 문장만, 쓸 수 없는 함수 없이 써 주세요',
  reader_unavailable: '자유 조회 설정이 안 되어 있습니다(관리자: ai_reader 마이그레이션 확인)',
  // 12-19 전체 권한 db_change
  bad_ops: '도구 입력이 맞지 않습니다', stale: '그새 데이터가 바뀌었습니다 — 다시 말씀해 주세요',
  // 12-19 GitHub 도구(github.ts)
  not_mergeable: 'GitHub가 합칠 수 없다고 합니다(충돌이거나 브랜치 보호 규칙)',
  github_busy: 'GitHub 잠시 안 됨 — 다시 눌러 주세요', github_auth: 'GitHub 토큰 권한·만료를 확인하세요',
  writer_unavailable:'DB 바꾸기 설정이 안 되어 있습니다(관리자: ai_writer 마이그레이션 확인)',
  // 12-19 최종 리뷰 M3·M6
  drive_failed: 'Drive 작업이 실패했습니다', upstream_busy: '서버(DB·Drive) 연결이 잠시 안 됩니다 — 잠시 뒤 다시 해 주세요',
  submission_busy: '그날 그 사람 조사DB를 다른 작업(이름 바꾸기·삭제)이 쓰는 중입니다 — 잠시 뒤 다시 해 주세요',
  submission_exists: '같은 날 같은 이름 제출이 새로 있습니다(또는 이름 바꾸기·삭제 중) — 되돌리면 섞입니다',
  // 12-20 영상조사DB 삭제(full/video.ts)
  etc_merging: 'ETC 병합 중입니다 — 끝난 뒤 다시 해 주세요',
  video_exists: '같은 날 같은 이름 영상조사DB가 새로 올라와 있습니다 — 되돌리면 섞입니다',
  too_many_files: '바뀐 파일이 너무 많아(1000개 넘음) 다 확인할 수 없습니다 — 컴퓨터에서 합쳐 주세요',
};
export const errText = (e: unknown) => (e instanceof HttpError ? ERR[e.code] ?? e.code : e instanceof Error && /permission denied/.test(e.message) ? '볼 수 없는 표·칸입니다' : '처리하지 못했습니다');

// 대시보드 값은 바운더리 수백 줄이라 그대로면 비서가 받는 글 상한을 넘는다 — 화면용 칸(폴리곤·링크 색인·누가/언제 고침)을 빼고,
// 같은 모양 객체 배열은 {cols, rows} 표로 접는다(칸 이름이 줄마다 반복되지 않게).
// 바운더리 줄(bid 있음)은 물어볼 만한 칸만 — 345줄 도시도 약 4만 자 안.
const DROP = /^(polygon\w*|link_(idx|box|rev)|poly_rev|etag|sheet_id|notice_latest)$/;
const BND = new Set(['city_id', 'bid', 'kind', 'week', 'assignee', 'assignee_field', 'status', 'status_by_hand', 'length_m', 'done_m_shown', 'done_m',
  'rk4_length_m', 'start_date', 'end_date', 'field_done', 'video_done', 'manual_done', 'note']);
export function compact(v: unknown): unknown {
  if (Array.isArray(v)) {
    if (v.length > 1 && v.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      const isBnd = v.every((x) => 'bid' in (x as object));
      const cols = [...new Set(v.flatMap((x) => Object.keys(x as object)))].filter((k) => (isBnd ? BND.has(k) : !DROP.test(k)));
      return { cols, rows: v.map((x) => cols.map((k) => compact((x as Record<string, unknown>)[k] ?? null))) };
    }
    return v.map(compact);
  }
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).filter(([k]) => !DROP.test(k)).map(([k, x]) => [k, compact(x)]));
  }
  return v;
}

export function makeTools(env: BotEnv, fetchFn: FetchFn, log: Logger, begin: Begin, now: () => Date = () => new Date()) {
  const db = makeDb(env as unknown as Env, fetchFn, log);
  // 12-17 점검: 문제 기록 + 관리자 텔레그램(절대 던지지 않는다)
  const report = (place: string, message: string, detail: string) =>
    db.rpc('app_error_report', { p_source: '텔레그램', p_who: '', p_place: place, p_message: message, p_detail: detail.slice(0, 500) })
      .catch(() => log('bot', 'report_failed'));
  const ctxFor =(name: string): AppCtx => ({
    db, name, now: now(), storage: makeDriveStorage(env as unknown as Env, fetchFn, log), env: env as unknown as Env, origin: null, fetchFn, log,
  });

  async function readTool(user: BotUser, name: string, input: Record<string, unknown>): Promise<unknown> {
    const ctx = ctxFor(user.name);
    switch (name) {
      case 'overview': return compact(await APP_ACTIONS.overview(ctx, { polygons: false }));
      case 'dashboard': return compact(await APP_ACTIONS.dashboard(ctx, { city_id: input.city_id, polygons: false }));
      case 'report': return lengthReport(ctx, input);
      case 'docs': {
        const doc = DOCS[String(input.name)];
        if (!doc) throw new HttpError(400, 'bad_request');
        return doc;
      }
      case 'day_status': return APP_ACTIONS.admin_day(ctx, { day: input.day });
      case 'iwizard_live': return APP_ACTIONS.iwizard_live(ctx, {});
      case 'iwizard_jobs': return APP_ACTIONS.iwizard_jobs(ctx, { day: input.day });
      case 'n1_live': {
        const r = await N1_ACTIONS.n1_live(ctx, {}) as { job?: { log?: string } | null };
        if (r.job?.log) r.job.log = r.job.log.slice(-3000); // 끝부분만(전체는 n1_log)
        return r;
      }
      case 'n1_log': return N1_ACTIONS.n1_log(ctx, { id: input.id });
      case 'failure_log': return APP_ACTIONS.failure_log(ctx, { days: input.days ?? 7 });
      case 'db_schema': return readSchema(begin);
      case 'query': return readQuery(begin, input.sql);
    }
    throw new HttpError(400, 'bad_request');
  }

  // 12-17 report: 도시마다 대시보드(폴리곤 없이) + 그날 daily_done → report.ts. city_id 없으면 전 도시 + 합계.
  async function lengthReport(ctx: AppCtx, input: Record<string, unknown>) {
    const today = riyadhToday(ctx.now);
    const day = typeof input.day === 'string' ? input.day : today;
    const one = async (cityId: number) => {
      const dash = await APP_ACTIONS.dashboard(ctx, { city_id: cityId, polygons: false }) as CityDash;
      const dd = await APP_ACTIONS.daily_done_for(ctx, { city_id: cityId, day }) as { computed?: boolean; daily_done?: DoneRow[] };
      return cityReport(dash, day, today, dd.daily_done ?? [], !!dd.computed);
    };
    if (input.city_id != null) return one(Number(input.city_id));
    const ov = await APP_ACTIONS.overview(ctx, { polygons: false }) as { cities?: { id: number }[] };
    const all = await Promise.all((ov.cities ?? []).map((c) => one(Number(c.id))));
    const sum = (f: (r: (typeof all)[number]) => string) => km2(all.reduce((s, r) => s + Number(f(r)) * 1000, 0));
    return {
      day, 전체_계산_완료: all.every((r) => r.computed),
      합계: { 누적_완료_km: sum((r) => r.누적.완료_km), 그날_메인도로_km: sum((r) => r.그날.메인도로_km), 그날_골목길_km: sum((r) => r.그날.골목길_km), 그날_합계_km: sum((r) => r.그날.합계_km) },
      도시: all,
    };
  }

  async function runCommand(user: BotUser, tool: string, args: Record<string, unknown>, chat?: number): Promise<string> {
    // 12-16: 텔레그램에서 요청한 것은 진행·완료 알림을 그 방으로(20261216000600 bot_set_notify)
    // 12-17 점검: 알림 방을 못 정하면 "여기로 알려 드립니다"가 거짓말이 된다 — 그때는 한 줄 덧붙인다
    let notifyLost = false;
    const notify = async (kind: string, id: unknown) => {
      if (chat == null) return;
      await db.rpc('bot_set_notify', { p_kind: kind, p_id: id, p_chat: chat }).catch(() => { notifyLost = true; });
    };
    const lost = (s: string) => (notifyLost ? `${s}\n⚠ 진행 알림을 이 방으로 정하지 못했습니다 — 웹 대시보드 요청 목록에서 확인해 주세요.` : s);
    if (tool === 'weekly_shot') return weekly(args, chat);
    if (tool === 'pc_get') return pcGet(user, args, chat);
    if (tool === 'pc_upload') return pcGet(user, { day: args.day, kind: 'upload' }, chat); // 본인 PC만(서버도 본다)
    if (!user.can_command) return '명령 권한이 없습니다(웹 [설정] 「텔레그램 비서」에서 [명령 가능]을 켜야 합니다).';
    const ctx = ctxFor(user.name);
    const day = args.day;
    try {
      switch (tool) {
        case 'compute_request': {
          const r = await APP_ACTIONS.compute_request(ctx, { day }) as { run_id: number };
          await notify('compute', r.run_id);
          return lost(`${day} 매일 계산을 요청했습니다(run ${r.run_id}). 끝나면 여기로 알려 드립니다.`);
        }
        case 'etc_merge_request':
          await ETC_MERGE_ACTIONS.etc_merge_request(ctx, { day });
          if (chat != null) await db.rpc('bot_set_notify_etc', { p_day: day, p_chat: chat }).catch(() => { notifyLost = true; });
          return lost(`${day} ETC 병합을 요청했습니다. 끝나면 여기로 알려 드립니다.`);
        case 'iwizard_request': {
          let { names, videos } = args as { names?: string[]; videos?: string[] };
          if (!Array.isArray(names)) {
            const c = await APP_ACTIONS.iwizard_candidates(ctx, { day }) as { names?: string[]; field?: string[] };
            const field = new Set(c.field ?? []);
            names = (c.names ?? []).filter((n) => !field.has(n));
            videos = [];
          }
          const id = await APP_ACTIONS.iwizard_request(ctx, { day, names, videos: videos ?? [] });
          await notify('iwizard', id);
          return lost(`iWizard 요청 ${id}번을 등록했습니다 — ${day} · ${[...names, ...(videos ?? []).map((v) => `${v}(영상)`)].join(', ')}. 회사 랩탑이 가져가 올립니다. 단계·결과는 여기로 알려 드립니다.`);
        }
        case 'n1_cancel': {
          const job = ((await N1_ACTIONS.n1_live(ctx, {})) as { job?: { id: number; status: string } | null }).job;
          if (!job || !['pending', 'running'].includes(job.status)) return '취소할 N1 요청이 없습니다(대기·진행 중인 것이 없음).';
          try {
            await N1_ACTIONS.n1_cancel(ctx, { id: job.id });
          } catch (e) {
            if (e instanceof HttpError && e.code === 'conflict') return `N1 ${job.id}번은 이미 iWizard를 켜서 올리는 중이라 취소할 수 없습니다.`;
            throw e;
          }
          return `N1 ${job.id}번을 취소했습니다.`;
        }
        case 'iwizard_cancel': {
          const job = ((await APP_ACTIONS.iwizard_live(ctx, {})) as { job?: { id: number; status: string } | null }).job;
          if (!job || !['pending', 'claimed'].includes(job.status)) return '취소할 iWizard 요청이 없습니다(대기·진행 중인 것이 없음).';
          try {
            await APP_ACTIONS.iwizard_cancel(ctx, { id: job.id });
          } catch (e) {
            if (e instanceof HttpError && e.code === 'conflict') return `iWizard 요청 ${job.id}번은 이미 업로드를 시작해서 취소할 수 없습니다.`;
            throw e;
          }
          return `iWizard 요청 ${job.id}번을 취소했습니다.`;
        }
        case 'n1_request': {
          const id = await N1_ACTIONS.n1_request(ctx, { day, use_r: args.use_r ?? true });
          await notify('n1', id);
          const live = await N1_ACTIONS.n1_live(ctx, {}) as { now: string; worker_seen: string | null };
          const ago = live.worker_seen ? (Date.parse(live.now) - Date.parse(live.worker_seen)) / 1000 : Infinity;
          return lost(`N1 요청 ${id}번을 등록했습니다 — ${day}.` + (ago > 90
            ? ' ⚠ 요청 받는 업로더가 지금 응답이 없습니다(꺼져 있거나 「이 PC에서 N1 요청 받기」가 꺼짐) — 켜지면 그때 올립니다.'
            : ' 업로더가 30초 안에 가져가 올립니다. "N1 로그"로 진행을 볼 수 있습니다. 시작·결과는 여기로 알려 드립니다.'));
        }
      }
      return '모르는 명령입니다.';
    } catch (e) {
      log('bot_cmd', tool, e instanceof HttpError ? e.code : 'error');
      // 12-17 점검: 사람 잘못(400·403·409)이 아닌 오류는 관리자에게도
      if (!(e instanceof HttpError) || e.status >= 500) await report(`텔레그램 명령 ${tool}`, `${user.name}의 텔레그램 명령이 서버 오류로 실패했습니다 — 웹에서 같은 요청을 해 보세요.`, errText(e));
      return `실행하지 못했습니다: ${errText(e)}`;
    }
  }

  // 12-16 버튼 고르기용 그날 후보(업로더 요청 창과 같은 iwizard_candidates)
  const cands = async (user: BotUser, day: string) => {
    const c = await APP_ACTIONS.iwizard_candidates(ctxFor(user.name), { day }) as { names?: string[]; videos?: string[]; field?: string[] };
    return { names: c.names ?? [], videos: c.videos ?? [], field: c.field ?? [] };
  };

  // 12-16 위클리 캡처: 도시 목록(읽기 전용 조회)·GitHub 러너에 맡기기(weekly-shot.yml)
  // 12-16(사용자 「리야드 외 다른 지역 선택이 안되고」): 운영 DB(postgres.js)는 bigint를 글자("8")로 준다 — 버튼(숫자 비교)이 안 맞았다
  const cities = async () => ((await readQuery(begin, 'select id, name from cities order by name')) as { rows: { id: unknown; name: string }[] })
    .rows.map((r) => ({ id: Number(r.id), name: r.name }));
  async function weekly(args: Record<string, unknown>, chat?: number): Promise<string> {
    const a = args as { day?: unknown; city?: unknown; tabs?: unknown; cities?: { id: number; name: string }[] };
    const tabs = Array.isArray(a.tabs) ? a.tabs.filter((x) => x === 'main' || x === 'alley') : ['main'];
    if (chat == null || typeof a.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(a.day) || !Number.isSafeInteger(a.city) || !tabs.length) {
      return '날짜·도시·종류(메인도로/골목길)를 골라 주세요.';
    }
    try {
      await dispatchGithub(env as unknown as Env, fetchFn, 'weekly_shot', { chat, city_id: a.city, day: a.day, tabs: tabs.join(',') });
    } catch (e) {
      log('bot_cmd', 'weekly_shot', e instanceof HttpError ? e.code : 'error');
      return `위클리 캡처를 맡기지 못했습니다: ${errText(e)}`;
    }
    const city = a.cities?.find((c) => c.id === a.city)?.name ?? '';
    return `📸 위클리 캡처를 맡겼습니다 — ${a.day} · ${city} · ${tabs.map((k) => (k === 'main' ? '메인도로' : '골목길')).join('·')}. 1~2분 뒤 여기로 사진이 옵니다.`;
  }

  // 12-16 PC로 받기: 업로더가 30초마다 가져간다(app_pc_job_request — 다른 사람 PC는 SQL이 관리자만). 위클리는 러너가 찍어 잠깐 DB에 둔다.
  const pcPeople = async () => (await db.rpc<string[]>('bot_pc_people', {})) ?? [];
  async function pcGet(user: BotUser, args: Record<string, unknown>, chat?: number): Promise<string> {
    const a = args as { day?: unknown; kind?: unknown; target?: unknown; folder?: unknown; city?: unknown; tabs?: unknown; cities?: { id: number; name: string }[] };
    const kind = String(a.kind ?? '');
    const tabs = Array.isArray(a.tabs) ? a.tabs.filter((x) => x === 'main' || x === 'alley') : [];
    if (typeof a.day !== 'string' || !['etc', 'control', 'shp', 'weekly', 'upload'].includes(kind) || (kind === 'weekly' && (!tabs.length || !Number.isSafeInteger(a.city)))) {
      return '무엇·날짜(위클리는 도시·종류)를 골라 주세요.';
    }
    if (kind !== 'upload' && (a as { to?: unknown }).to === 'chat') return chatGet(user, kind, a.day, args, chat);
    const target = kind === 'upload' ? user.name : typeof a.target === 'string' && a.target ? a.target : user.name;
    const folder = kind !== 'upload' && typeof a.folder === 'string' && a.folder.trim() ? a.folder.trim() : null;
    let r: { id: number; worker_seen: string | null } | undefined;
    try {
      r = await db.rpc('app_pc_job_request', { p_actor: user.name, p_target: target, p_kind: kind, p_day: a.day, p_folder: folder,
        p_params: kind === 'weekly' ? { city_id: a.city, tabs } : {}, p_chat: chat ?? null, p_files: kind === 'weekly' ? tabs.length : 0 });
      if (kind === 'weekly') await dispatchGithub(env as unknown as Env, fetchFn, 'weekly_shot', { chat: chat ?? 0, city_id: a.city, day: a.day, tabs: tabs.join(','), pc_job: r!.id });
    } catch (e) {
      log('bot_cmd', 'pc_get', e instanceof HttpError ? e.code : 'error');
      // 12-17 점검: 요청은 만들었는데 캡처 러너를 못 깨웠으면 그 요청을 바로 실패로(예전엔 하루 뒤 '취소됨'이 따로 왔다)
      if (r) {
        await db.rpc('pc_job_fail', { p_job: r.id, p_error: '위클리 캡처 러너(GitHub)를 시작하지 못했습니다' }).catch(() => {});
        await report('텔레그램 위클리 받기', 'GitHub 러너를 시작하지 못했습니다 — GITHUB_TOKEN 만료·Actions 막힘을 확인하세요.', errText(e));
      }
      if (e instanceof HttpError && e.code === 'bad_request' && folder) return '폴더는 D:\\보고서처럼 드라이브부터 적어 주세요.';
      if (e instanceof HttpError && kind === 'upload') return e.code === 'conflict' ? `${a.day} 조사DB 올리기가 이미 대기·진행 중입니다.` : e.code === 'bad_request' ? '올리기는 오늘부터 14일 전까지만 됩니다.' : `올리기 요청을 못 했습니다: ${errText(e)}`;
      return `받기 요청을 못 했습니다: ${errText(e)}`;
    }
    if (!r) return '받기 요청을 못 했습니다.';
    const seen = r.worker_seen ? Date.now() - Date.parse(r.worker_seen) : Infinity;
    const what = { etc: 'ETC 병합본', control: '통제정보', shp: 'iWizard SHP', weekly: '위클리 캡처', upload: '조사DB' }[kind];
    if (kind === 'upload') {
      return `📤 ${a.day} 조사DB 올리기 → ${target} PC 요청 ${r.id}번.` + (seen < 120_000
        ? ' 업로더가 곧 올리고, 올리기와 그 매일 계산이 끝나면 여기로 한 번에 알려 드립니다.'
        : ' ⚠ 내 PC 업로더가 지금 꺼져 있는 것 같습니다 — 15분 안에 켜면 올리고, 아니면 취소됩니다(그때 알려 드립니다).');
    }
    // 12-17: 업로더는 30초마다 묻는다 — 2분 넘게 소식 없으면 꺼진 것으로. 15분 넘게 못 가져가면 서버가 취소하고 알린다(ops_tick).
    return `📥 ${a.day} ${what} → ${target} PC(${folder ?? '받는 곳'}) 요청 ${r.id}번.` + (seen < 120_000
      ? ' 업로더가 곧 받고, 끝나면 여기로 알려 드립니다.'
      : ' ⚠ 그 PC 업로더가 지금 꺼져 있는 것 같습니다 — 15분 안에 켜면 받고, 아니면 취소됩니다(그때 알려 드립니다).');
  }

  // 12-17 사용자 「텔레그램에서 받기 요청할 때 채팅으로 받을지 컴퓨터로 받을지 선택」: 채팅 = Drive에서 꺼내 이 방에 파일로(위클리는 사진 —
  // 위클리 캡처와 같은 러너). 텔레그램 봇 파일 상한 50MB — 넘으면 PC로 받기 안내. 권한은 웹·업로더와 같은 액션이 본다.
  async function chatGet(user: BotUser, kind: string, day: string, args: Record<string, unknown>, chat?: number): Promise<string> {
    if (chat == null) return '채팅으로 받기는 텔레그램 방에서만 됩니다.';
    if (kind === 'weekly') return weekly(args, chat);
    const ctx = ctxFor(user.name);
    const ymd = day.replaceAll('-', '');
    const what = { etc: 'ETC 병합본', control: '통제정보', shp: 'iWizard SHP' }[kind] ?? kind;
    let file: { id: string; size: number; name: string } | null = null;
    try {
      if (kind === 'etc') {
        const f = await ETC_MERGE_ACTIONS.etc_merged_file(ctx, { day }) as { id: string; size: number } | null;
        if (f) file = { id: f.id, size: Number(f.size), name: `${ymd}_ETC_병합본.db` };
      } else if (kind === 'shp') {
        const l = await APP_ACTIONS.shp_list(ctx, { day: ymd }) as { files: { id: string; size: number; path: string }[] };
        const z = l.files.length === 1 && l.files[0].path === shpZipName(ymd) ? l.files[0] : null;
        if (!z && l.files.length) return `${day} SHP는 예전 방식(낱개 파일)이라 채팅으로 못 보냅니다 — [🖥 PC로]를 골라 주세요.`;
        if (z) file = { id: z.id, size: Number(z.size), name: z.path };
      } else if (kind === 'control') {
        const st = await CONTROL_INFO_ACTIONS.control_info_mine(ctx, {}) as { city_id?: number; city?: string } | null;
        if (st?.city_id) {
          const f = await db.rpc<{ file_id: string; size: number | null }>('app_control_info_file', { p_actor: user.name, p_city: st.city_id, p_day: day })
            .catch((e) => (e instanceof HttpError && e.code === 'not_found' ? null : Promise.reject(e)));
          if (f?.file_id && Number(f.size) > 0) file = { id: f.file_id, size: Number(f.size), name: `${ymd}_통제정보_${st.city ?? st.city_id}.zip` };
        }
      }
    } catch (e) {
      return `${day} ${what}를 찾지 못했습니다: ${errText(e)}`;
    }
    if (!file) return `${day} ${what}가 아직 없습니다.`;
    if (file.size > TG_FILE_MAX) return `${file.name}는 ${(file.size / 1048576).toFixed(0)}MB라 텔레그램(50MB 상한)으로 못 보냅니다 — [🖥 PC로]를 골라 주세요.`;
    try {
      const { token } = await ctx.storage.accessToken();
      const res = await fetchFn(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`drive ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length !== file.size) throw new Error('size');
      if (!(await sendDocument(env, fetchFn, log, chat, file.name, bytes, `${day} ${what}`))) return `${file.name}를 텔레그램으로 보내지 못했습니다 — 잠시 뒤 다시 하거나 [🖥 PC로]를 골라 주세요.`;
    } catch (e) {
      log('bot_cmd', 'chat_get', e instanceof Error ? e.message : 'error');
      return `${what} 파일을 가져오지 못했습니다(Drive) — 잠시 뒤 다시 해 주세요.`;
    }
    return `📎 ${file.name} 보냈습니다.`;
  }

  return { readTool, runCommand, cands, cities, pcPeople, ctxFor };
}
