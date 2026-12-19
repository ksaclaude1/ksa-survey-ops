// 12-19 비서 전체 권한 — 웹 관리자 동작 web_action(설계 §6.5): upload-session ACTION_TABLE의 동작을 허용 목록(WEB_ALLOW)에 있는 것만,
// 요청한 사람(배준호) 이름으로 그대로 부른다 — 권한은 SQL이 본다(소유자 전용은 403). 되돌리기 없음.
import { ACTION_TABLE } from '../../upload-session/handler.ts';
import type { AppCtx } from '../../upload-session/actions/app.ts';
import { HttpError } from '../../upload-session/errors.ts';
import type { ToolDef } from '../tools.ts';
import type { KindOps } from './confirm.ts';

export const WEB_ACTION_TOOL: ToolDef = {
  name: 'web_action',
  description: '웹 관리자 동작 — 바운더리 상태·완료일·도시 설정·공지·사용자 관리는 이걸로(db_change보다 먼저). 되돌리기 없음',
  input_schema: {
    type: 'object',
    properties: { action: { type: 'string', description: '웹 동작 이름(예: set_status, notice_save)' }, body: { type: 'object', description: '웹이 보내는 본문 그대로' } },
    required: ['action', 'body'], additionalProperties: false,
  },
};

// 데이터를 바꾸는 관리자 동작(이름 그대로). 새 동작이 생기면 full_web 시험이 깨져 어느 쪽인지 정하게 한다.
export const WEB_ALLOW: readonly string[] = [
  'set_status', 'set_dates', 'set_manual_done', 'set_assignee', // 바운더리 상태·날짜·완료·담당
  'boundaries_upsert', 'boundaries_add_only', 'boundaries_attr_length', 'boundaries_overwrite', 'link_overwrite', 'boundaries_delete', // 바운더리·링크 가져오기·덮어쓰기·지우기
  'boundary_delete', 'boundary_delete_kind', 'boundary_rename',
  'assign_apply', 'assign_undo', 'plan_set', 'work_schedule_set', // 배분·계획·근무표
  'city_create', 'city_rename', 'city_delete', 'city_set_total', 'city_set_main_road_k', 'city_set_main_calc', 'city_set_period', // 도시 설정
  'city_holidays_set', 'city_member_save', 'city_member_delete', 'city_sheet_tab', 'city_set_sheet_tab', 'city_set_video_sheet', 'city_video_sheet_sync', 'sheet_id_set',
  'map_center_set', 'len_map_set', 'map_order_set', 'map_stroke_set', 'settings_set', 'status_tab_set', // 지도·설정
  'notice_save', 'notice_delete', // 공지
  'user_save', 'user_rename', 'upload_rename', 'user_delete', 'skip_today_for', 'day_unskip_for', // 사용자·업로드 이름
  'set_field_done', 'set_video_note', 'set_video_done', 'video_remove', // 현장·영상 완료
  'control_info_set_ammana', 'errors_resolve', 'api_key_revoke', 'api_webhook_delete',
];

// 읽기 전용·로그인·업로드 세션·토큰/PAR/키/PIN을 돌려주거나 받는 동작·전용 도구(compute_request 등)가 따로 있는 동작·브라우저/업로더 전용.
export const WEB_DENY: readonly string[] = [
  // app: 읽기·조회
  'me', 'dashboard', 'overview', 'users', 'map_settings', 'len_map', 'map_daily_links', 'cities', 'daily_done_for', 'progress_as_of', 'submissions_for', 'daily_totals',
  'plan_get', 'work_schedule_get', 'no_plan_today', 'notices', 'notice_latest', 'notice_file_get', 'iwizard_notify_get', 'iwizard_done_latest', 'status_tab_get', 'status_tab_mine',
  'failure_log', 'admin_day', 'download_list', 'shp_list', 'asset_get', 'installer_info', 'installer_get',
  // app: 전용 도구가 있거나 업로더·실행기 전용
  'iwizard_request', 'iwizard_claim', 'iwizard_update', 'iwizard_ping', 'iwizard_live', 'iwizard_etc_merge', 'iwizard_jobs', 'iwizard_candidates', 'iwizard_cancel', 'iwizard_preview',
  'compute_request', 'upload_city', 'skip_today', 'iwizard_notify_set',
  // app: 비밀값·PIN·PAR
  'n1_par_set', 'n1_par_info', 'n1_par_get', 'user_set_pin',
  // app: 큰 가져오기·드라이브·시트·네트워크 파일(브라우저·사람 확인 흐름)
  'boundaries_stage', 'link_stale', 'import_trash_old', 'asset_sessions', 'network_ksa_finish', 'network_ksa_status', 'link_files', 'link_compact_status', 'import_files', 'txt_files',
  'main_files', 'txt_texts', 'drive_folders', 'drive_folders_make_system', 'sheet_tabs', 'sheet_values', 'assign_plan', 'assign_instruct', 'sheet_only_cities', 'sheet_city_users',
  'sheet_city_inactive', 'sheet_city_boundaries', 'sheet_import', 'sheet_upload', 'city_video_sheet',
  // 외부 API 관리(키·웹훅 비밀값)
  'api_list', 'api_logs', 'api_key_create', 'api_webhook_create', 'api_webhook_set', 'api_webhook_test',
  // ETC 병합·통제정보·현장 업로더·조사DB·영상DB
  'etc_merge_status', 'etc_merge_request', 'etc_merge_statuses', 'etc_import_check', 'etc_import_merge', 'etc_base_info', 'road_control_info', 'road_control_get', 'etc_merged_file', 'etc_merge_get',
  'control_info_status', 'control_info_mine', 'control_info_get', 'control_info_admin', 'control_info_par_set', 'control_info_ammana', 'control_info_request',
  'complete_on', 'uploader_boundaries', 'uploader_take', 'boundaries_finish', 'survey_db_list', 'survey_db_get', 'user_delete_info', 'video_sessions', 'video_complete',
  // N1·PC 작업·문제 기록·봇 설정(봇 권한 자체는 웹 동작으로 안 바꾼다)
  'pc_job_claim', 'pc_job_update', 'pc_job_files', 'n1_request', 'n1_claim', 'n1_manual', 'n1_update', 'n1_cancel', 'n1_live', 'n1_log',
  'error_report', 'errors_get', 'bot_groups_get', 'bot_groups_set', 'bot_link', 'bot_users_get', 'bot_users_set',
];

const bad = (why: string) => new HttpError(400, 'bad_request', why);
const SECRET = /(^|_)(pin|secret|token|key|password|par)(_|$)/i; // pinned 같은 칸은 안 걸리게 낱말 단위
const cut = (s: string, n = 1500) => (s.length > n ? `${s.slice(0, n)}…` : s);
const shown = (body: Record<string, unknown>) => cut(JSON.stringify(body, (k, v) => (SECRET.test(k) ? '(숨김)' : v)));

function parse(input: Record<string, unknown>): { action: string; body: Record<string, unknown> } {
  const { action, body } = input;
  if (typeof action !== 'string' || !action) throw bad('action(웹 동작 이름)이 없습니다');
  if (!(WEB_ALLOW as readonly string[]).includes(action) || !Object.hasOwn(ACTION_TABLE, action)) throw bad(`${action}는 웹 동작으로 부를 수 없습니다(없거나 읽기·로그인·비밀값 동작) — 읽기는 전용 도구를 쓰세요`);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('body가 객체가 아닙니다');
  return { action, body: body as Record<string, unknown> };
}

export function webKind(ctxFor: (name: string) => AppCtx): KindOps {
  return {
    async preview(_user, input) {
      const { action, body } = parse(input);
      return {
        kind: 'web', summary: `웹 동작 ${action}`, detail: { action, body }, preview: {}, undoable: false,
        text: `웹 동작 ${action}\n${shown(body)}\n되돌리기 없음`,
      };
    },
    async execute(user, change) {
      const { action, body } = parse(change.detail);
      try {
        const out = await (ACTION_TABLE as Record<string, (ctx: AppCtx, body: Record<string, unknown>) => Promise<unknown> | unknown>)[action](ctxFor(user.name), body);
        return `${action} 완료 — ${cut(JSON.stringify(out ?? null) ?? 'null')}`;
      } catch (e) {
        // 허용 목록은 전부 관리자 동작 — 관리자인데 403이면 소유자 전용
        if (e instanceof HttpError && e.status === 403) throw new HttpError(403, 'owner_only');
        throw e;
      }
    },
  };
}
