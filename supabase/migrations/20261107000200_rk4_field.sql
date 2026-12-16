-- 37차 (사용자 요청 2026-11-07, 급함): RK4 일일 연장 새 계산 + 현장 조사자 + 업로드 창에서 바운더리 완료.
-- · daily_done을 도로 등급으로 나눈다: main_m(메인도로) · rk4_m(RK4) · alley_m(골목길). done_m = 세 값의 합(호환).
--   옛 줄은 null 그대로("구분 없음") — 자동으로 다시 계산하지 않는다(관리자가 최근 7일은 [다시 계산]으로 나눌 수 있다).
-- · 현장 조사자 = 활성 조사자 + users.is_field. 담당 바운더리는 절대 자동 완료하지 않는다(사람 완료로만) — 자동은 진행예정·진행중·
--   시작일과 [현장 완료] 체크뿐: 담당자가 그날 새로 연 rst에 앞 날부터 진행 중인 그 바운더리 링크가 있으면 계산이 체크한다
--   (field_done_by '자동'). 사람이 현황 비고 칸에서 끄면 field_done_manual_off — 그 바운더리는 다시 자동 체크하지 않는다.
-- · 영상 조사 현황: 현장 완료된 바운더리 목록 + 영상 조사 메모(video_note — 조사자·관리자 누구나) + 영상 조사 완료(video_done, 고른 날 —
--   관리자·담당자만, 바운더리 사람 완료와 같은 권한).
-- · 사람 완료(어느 길이든 — 현황 상태 고르기·업로더 창·영상 조사 [둘 다 완료])는 그 날 아직 안 센 배정 링크 전부를 담당자 몫으로 센다
--   (엔진 manual_today — RK4 → rk4_m, 그 밖 골목 → alley_m, 메인 → main_m).
-- · 업로더 창의 바운더리 완료(날짜 고름, 고르지 않으면 아무것도 안 씀): 조사자 바운더리 = 그 날짜로 사람 완료(app_complete_on), 지난 날이면
--   그 날의 계산을 늦은 완료처럼 다시 한다(manual_done_day가 고른 날을 돌려주게 manual_done_on). 현장 조사자 바운더리 = 현장 완료 체크.
-- 함수는 모두 마지막 정의를 그대로 복사해 필요한 곳만 바꿨다(파일·함수 이름은 각 정의 위 주석).

alter table public.daily_done
  add column if not exists main_m double precision,
  add column if not exists rk4_m double precision,
  add column if not exists alley_m double precision;

alter table public.users add column if not exists is_field boolean not null default false;
update public.users set is_field = true where name in ('말릭1', '말릭2', '우스만') and not is_field;

alter table public.boundaries
  add column if not exists field_done boolean not null default false,
  add column if not exists field_done_at timestamptz,
  add column if not exists field_done_by text,
  add column if not exists field_done_manual_off boolean not null default false, -- 사람이 [현장 완료]를 끈 적 있음 — 자동 체크 안 함
  add column if not exists video_note text check (length(video_note) <= 1000),
  add column if not exists video_note_by text,
  add column if not exists video_note_at timestamptz,
  add column if not exists video_done boolean not null default false, -- 영상 조사 완료(사람이 고른 날 video_done_at)
  add column if not exists video_done_at date,
  add column if not exists video_done_by text,
  -- 업로더 창에서 지난 날로 완료한 날. 같은 완료 행동(status_manual_at이 manual_done_on_at과 같음)일 때만 manual_done_day가 쓴다
  -- — 그 뒤 사람이 상태를 다시 고르면 저절로 무시된다.
  add column if not exists manual_done_on date,
  add column if not exists manual_done_on_at timestamptz;

-- 현장 조사자인지(활성 조사자 + is_field). 뷰·계산·권한이 같이 쓴다.
create function public.is_field(p_name text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.users as u where u.name = p_name and u.active and u.is_surveyor and u.is_field);
$$;
revoke all on function public.is_field(text) from public, anon, authenticated;
grant execute on function public.is_field(text) to service_role;

-- 20261105000250 manual_done_day + 업로더 창에서 고른 지난 날(manual_done_on, 같은 완료 행동일 때만).
create or replace function public.manual_done_day(b public.boundaries) returns date
language sql stable
as $$ select case when public.eff_status(b) <> '완료' then null
                  when public.status_manual_wins(b) and b.status_manual = '완료' then
                    case when b.manual_done_on is not null and b.manual_done_on_at = b.status_manual_at then b.manual_done_on
                         else (b.status_manual_at at time zone 'Asia/Riyadh')::date end
                  when b.end_manual is not null and public.end_manual_wins(b) then (b.end_manual_at at time zone 'Asia/Riyadh')::date
             end $$;

-- 20261105000250 뷰 + assignee_field(담당자가 현장 조사자). b.*에 새 열이 끼므로 지우고 다시 만든다.
drop view public.v_boundaries;
create view public.v_boundaries as
select
  b.*,
  public.eff_status(b) as status,
  public.eff_start(b) as start_date,
  case when b.start_manual is not null and (public.start_manual_wins(b) or b.start_auto is null) then '수정됨' else b.start_flag end as start_kind,
  public.eff_end(b) as end_date,
  case when b.end_manual is not null and (public.end_manual_wins(b) or b.end_auto is null) then '수정됨' else b.end_flag end as end_kind,
  public.done_m_shown(b) as done_m_shown,
  public.status_manual_wins(b) as status_by_hand, -- 보이는 상태가 사람이 고른 것(화면 '· 수동')
  public.is_field(b.assignee) as assignee_field
from public.boundaries as b;

revoke all on public.v_boundaries from public, anon, authenticated;

-- 20261105000900_admin_hidden_sheet.sql app_dashboard 본문 + 바운더리 field_done·field_done_by·assignee_field, daily_done 3구분.
create or replace function public.app_dashboard(p_actor text, p_city_id bigint, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_cities jsonb;
  v_city public.cities;
  v_deadline jsonb;
  v_assign_defaults jsonb;
  v_last_run jsonb;
begin
  v_me := public.app_me(p_actor);

  v_cities := coalesce(
    (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c),
    '[]'::jsonb);
  v_deadline := coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb);
  -- 오류·경고 글은 관리자에게만(조사자는 상태·날짜·끝난 시각만).
  v_last_run := (select jsonb_build_object('id', r.id, 'day', r.day, 'status', r.status, 'reason', r.reason,
                                           'finished_at', r.finished_at, 'requested_at', r.requested_at)
                        || case when public.is_admin(p_actor)
                                then jsonb_build_object('warnings', r.warnings, 'error', r.error) else '{}'::jsonb end
                   from public.compute_runs as r order by r.id desc limit 1);

  if p_city_id is not null then
    select * into v_city from public.cities as c where c.id = p_city_id;
    if not found then
      raise exception 'not_found';
    end if;
  else
    select * into v_city from public.cities as c order by c.id limit 1;
  end if;

  if v_city.id is null then
    return jsonb_build_object(
      'me', v_me, 'cities', v_cities, 'city_id', null::bigint, 'today', p_today, 'deadline', v_deadline,
      'last_processed_day', null::date, 'total_m', null::double precision, 'total_src', null::text,
      'assign_defaults', null::jsonb, 'sheet_imported_at', null::timestamptz,
      'period_from', null::date, 'period_to', null::date, 'main_period_from', null::date, 'main_period_to', null::date,
      'last_assign', jsonb_build_object('main', null::jsonb, 'alley', null::jsonb), 'locals', '[]'::jsonb, 'main_road_k', null::jsonb,
      'main_calc', null::text, 'last_run', v_last_run,
      'surveyors', '[]'::jsonb, 'submissions', '[]'::jsonb,
      'boundaries', '[]'::jsonb, 'daily', '[]'::jsonb, 'daily_done', '[]'::jsonb)
      || case when public.is_admin(p_actor)
              then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
              else '{}'::jsonb end;
  end if;

  v_assign_defaults := (select r.params from public.assign_runs as r where r.city_id = v_city.id order by r.id desc limit 1);

  return jsonb_build_object(
    'me', v_me,
    'cities', v_cities,
    'city_id', v_city.id,
    'today', p_today,
    'deadline', v_deadline,
    'last_processed_day', v_city.last_processed_day,
    'total_m', v_city.total_m,
    'total_src', v_city.total_src,
    'assign_defaults', v_assign_defaults,
    'sheet_imported_at', v_city.sheet_imported_at,
    'period_from', v_city.period_from,
    'period_to', v_city.period_to,
    'main_period_from', v_city.main_period_from,
    'main_period_to', v_city.main_period_to,
    'last_assign', jsonb_build_object(
      'main', (select r.params from public.assign_runs as r where r.city_id = v_city.id and r.undone_at is null
                 and (r.items -> 0 ->> 'bid') like 'M-%' order by r.id desc limit 1),
      'alley', (select r.params from public.assign_runs as r where r.city_id = v_city.id and r.undone_at is null
                  and (r.items -> 0 ->> 'bid') not like 'M-%' order by r.id desc limit 1)),
    'locals', to_jsonb(v_city.locals),
    'main_road_k', to_jsonb(v_city.main_road_k),
    'main_calc', v_city.main_calc,
    'last_run', v_last_run,
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor and not u.hidden),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_today
           and not exists (select 1 from public.users as h where h.name = s.name and h.hidden)),
      '[]'::jsonb),
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'bid', b.bid, 'kind', b.kind, 'week', b.week, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
          'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m_shown, 'manual_done', b.manual_done,
        'status_by_hand', b.status_by_hand,
          'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
          'note', b.note,
          'field_done', b.field_done, 'field_done_by', b.field_done_by, 'field_done_at', b.field_done_at,
          'assignee_field', b.assignee_field,
          'video_note', b.video_note, 'video_note_by', b.video_note_by, 'video_note_at', b.video_note_at,
          'video_done', b.video_done, 'video_done_at', b.video_done_at, 'video_done_by', b.video_done_by) order by b.bid collate "C")
         from public.v_boundaries as b where b.city_id = v_city.id),
      '[]'::jsonb),
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.day desc, d.name collate "C")
         from public.daily_km as d where d.city_id = v_city.id),
      '[]'::jsonb),
    'daily_done', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'done_m', d.done_m, 'done_boundaries', d.done_boundaries,
                        'main_m', d.main_m, 'rk4_m', d.rk4_m, 'alley_m', d.alley_m)
                        order by d.day desc, d.name collate "C")
         from public.daily_done as d where d.city_id = v_city.id and d.day > p_today - 14 and d.day <= p_today),
      '[]'::jsonb)
  ) || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261106000100_poly_rev.sql app_dashboard_light 본문 + 바운더리 field_done·field_done_by·assignee_field, daily_done 3구분.
create or replace function public.app_dashboard_light(p_actor text, p_city_id bigint, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_cities jsonb;
  v_city public.cities;
  v_deadline jsonb;
  v_assign_defaults jsonb;
  v_last_run jsonb;
begin
  v_me := public.app_me(p_actor);

  v_cities := coalesce(
    (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c),
    '[]'::jsonb);
  v_deadline := coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb);
  -- 오류·경고 글은 관리자에게만(조사자는 상태·날짜·끝난 시각만).
  v_last_run := (select jsonb_build_object('id', r.id, 'day', r.day, 'status', r.status, 'reason', r.reason,
                                           'finished_at', r.finished_at, 'requested_at', r.requested_at)
                        || case when public.is_admin(p_actor)
                                then jsonb_build_object('warnings', r.warnings, 'error', r.error) else '{}'::jsonb end
                   from public.compute_runs as r order by r.id desc limit 1);

  if p_city_id is not null then
    select * into v_city from public.cities as c where c.id = p_city_id;
    if not found then
      raise exception 'not_found';
    end if;
  else
    select * into v_city from public.cities as c order by c.id limit 1;
  end if;

  if v_city.id is null then
    return jsonb_build_object(
      'me', v_me, 'cities', v_cities, 'city_id', null::bigint, 'today', p_today, 'deadline', v_deadline,
      'last_processed_day', null::date, 'total_m', null::double precision, 'total_src', null::text,
      'assign_defaults', null::jsonb, 'sheet_imported_at', null::timestamptz,
      'period_from', null::date, 'period_to', null::date, 'main_period_from', null::date, 'main_period_to', null::date,
      'last_assign', jsonb_build_object('main', null::jsonb, 'alley', null::jsonb), 'locals', '[]'::jsonb, 'main_road_k', null::jsonb,
      'main_calc', null::text, 'last_run', v_last_run,
      'surveyors', '[]'::jsonb, 'submissions', '[]'::jsonb,
      'boundaries', '[]'::jsonb, 'daily', '[]'::jsonb, 'daily_done', '[]'::jsonb)
      || case when public.is_admin(p_actor)
              then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
              else '{}'::jsonb end;
  end if;

  v_assign_defaults := (select r.params from public.assign_runs as r where r.city_id = v_city.id order by r.id desc limit 1);

  return jsonb_build_object(
    'me', v_me,
    'cities', v_cities,
    'city_id', v_city.id,
    'today', p_today,
    'deadline', v_deadline,
    'last_processed_day', v_city.last_processed_day,
    'total_m', v_city.total_m,
    'total_src', v_city.total_src,
    'assign_defaults', v_assign_defaults,
    'sheet_imported_at', v_city.sheet_imported_at,
    'period_from', v_city.period_from,
    'period_to', v_city.period_to,
    'main_period_from', v_city.main_period_from,
    'main_period_to', v_city.main_period_to,
    'last_assign', jsonb_build_object(
      'main', (select r.params from public.assign_runs as r where r.city_id = v_city.id and r.undone_at is null
                 and (r.items -> 0 ->> 'bid') like 'M-%' order by r.id desc limit 1),
      'alley', (select r.params from public.assign_runs as r where r.city_id = v_city.id and r.undone_at is null
                  and (r.items -> 0 ->> 'bid') not like 'M-%' order by r.id desc limit 1)),
    'locals', to_jsonb(v_city.locals),
    'main_road_k', to_jsonb(v_city.main_road_k),
    'main_calc', v_city.main_calc,
    'last_run', v_last_run,
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor and not u.hidden),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_today
           and not exists (select 1 from public.users as h where h.name = s.name and h.hidden)),
      '[]'::jsonb),
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'bid', b.bid, 'kind', b.kind, 'week', b.week, 'link_count', b.link_count, 'length_m', b.length_m,
          'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m_shown, 'manual_done', b.manual_done,
        'status_by_hand', b.status_by_hand,
          'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
          'note', b.note,
          'field_done', b.field_done, 'field_done_by', b.field_done_by, 'field_done_at', b.field_done_at,
          'assignee_field', b.assignee_field,
          'video_note', b.video_note, 'video_note_by', b.video_note_by, 'video_note_at', b.video_note_at,
          'video_done', b.video_done, 'video_done_at', b.video_done_at, 'video_done_by', b.video_done_by) order by b.bid collate "C")
         from public.v_boundaries as b where b.city_id = v_city.id),
      '[]'::jsonb),
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.day desc, d.name collate "C")
         from public.daily_km as d where d.city_id = v_city.id),
      '[]'::jsonb),
    'daily_done', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'done_m', d.done_m, 'done_boundaries', d.done_boundaries,
                        'main_m', d.main_m, 'rk4_m', d.rk4_m, 'alley_m', d.alley_m)
                        order by d.day desc, d.name collate "C")
         from public.daily_done as d where d.city_id = v_city.id and d.day > p_today - 14 and d.day <= p_today),
      '[]'::jsonb)
  ) || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261105000250 app_boundary_row 본문 + 현장 완료.
create or replace function public.app_boundary_row(p_city bigint, p_bid text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  return (
    select jsonb_build_object(
        'bid', b.bid, 'kind', b.kind, 'week', b.week, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
        'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m_shown, 'manual_done', b.manual_done,
        'status_by_hand', b.status_by_hand,
        'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
        'note', b.note,
          'field_done', b.field_done, 'field_done_by', b.field_done_by, 'field_done_at', b.field_done_at,
          'assignee_field', b.assignee_field,
          'video_note', b.video_note, 'video_note_by', b.video_note_by, 'video_note_at', b.video_note_at,
          'video_done', b.video_done, 'video_done_at', b.video_done_at, 'video_done_by', b.video_done_by)
      from public.v_boundaries as b
     where b.city_id = p_city and b.bid = p_bid
  );
end;
$$;

-- 20261105000900 app_daily_done_for 본문 + 3구분.
create or replace function public.app_daily_done_for(p_actor text, p_city bigint, p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_city public.cities;
  v_done jsonb;
begin
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  select * into v_city from public.cities as c where c.id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  v_done := coalesce(
    (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'done_m', d.done_m, 'done_boundaries', d.done_boundaries,
                        'main_m', d.main_m, 'rk4_m', d.rk4_m, 'alley_m', d.alley_m)
                      order by d.name collate "C")
       from public.daily_done as d where d.city_id = p_city and d.day = p_day),
    '[]'::jsonb);
  return jsonb_build_object(
    'day', p_day,
    'computed', jsonb_array_length(v_done) > 0
      or exists (select 1 from public.compute_runs as r where r.day = p_day and r.status = 'ok')
      or (not exists (select 1 from public.compute_runs) and v_city.last_processed_day is not null and p_day <= v_city.last_processed_day),
    'daily_done', v_done,
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.name collate "C")
         from public.daily_km as d where d.city_id = p_city and d.day = p_day),
      '[]'::jsonb));
end;
$$;

-- 20261105001100 compute_targets 본문 + boundaries[].field(담당자가 현장 조사자 — 엔진이 자동 완료 안 함)·field_done·field_off(사람이 [현장 완료]를 끈 적 있음 — 자동 체크 안 함).
create or replace function public.compute_targets(p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_day is null then
    raise exception 'bad_request';
  end if;

  return jsonb_build_object(
    'cities', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'id', c.id, 'name', c.name, 'main_road_k', to_jsonb(c.main_road_k), 'main_calc', c.main_calc,
          'network_md5', c.network_md5,
          'boundaries', coalesce(
            (select jsonb_agg(jsonb_build_object(
                'bid', b.bid, 'kind', b.kind, 'polygon', b.polygon, 'length_m', b.length_m,
                'status_auto', b.status_auto, 'start_auto', b.start_auto, 'end_auto', b.end_auto,
                'manual_done', public.manual_done_day(b) is not null,
                'manual_day', public.manual_done_day(b), 'assignee', b.assignee,
                'done_m', b.done_m, 'done_rk4_m', b.done_rk4_m, 'field', public.is_field(b.assignee),
                'field_done', b.field_done, 'field_off', b.field_done_manual_off,
                'frozen', public.eff_status(b) = '완료' and not (b.status_auto = '완료' and b.done_auto_day = p_day)
                          and public.manual_done_day(b) is distinct from p_day) order by b.bid collate "C")
               from public.boundaries as b where b.city_id = c.id),
            '[]'::jsonb)) order by c.id)
         from public.cities as c),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state) order by s.name collate "C")
         from public.submissions as s where s.day = p_day),
      '[]'::jsonb),
    'counted', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'city_id', k.city_id, 'kind', k.kind, 'link_idx', k.link_idx, 'bid', k.bid, 'first_day', k.first_day,
          'reason', k.reason)
          order by k.city_id, k.kind, k.link_idx)
         from public.counted_links as k where k.first_day <> p_day),
      '[]'::jsonb),
    'frozen_counted', coalesce(
      (select jsonb_agg(jsonb_build_object('city_id', k.city_id, 'kind', k.kind, 'link_idx', k.link_idx, 'bid', k.bid,
                                           'name', k.name) order by k.city_id, k.kind, k.link_idx)
         from public.counted_links as k join public.boundaries as b on b.city_id = k.city_id and b.bid = k.bid
        where k.first_day = p_day and public.eff_status(b) = '완료'
          and not (b.status_auto = '완료' and b.done_auto_day = p_day) and public.manual_done_day(b) is distinct from p_day),
      '[]'::jsonb));
end;
$$;

-- 20261105001100 compute_record 본문 + daily km null 허용·main_m/rk4_m/alley_m 저장.
create or replace function public.compute_record(p_run bigint, p_city bigint, p_day date, p_rows jsonb, p_daily jsonb, p_counted jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_el jsonb;
  v_bid text;
  v_status text;
  v_done double precision;
  v_rk4 double precision;
  v_start date;
  v_end date;
  v_km double precision;
  v_dbs int;
  v_main double precision;
  v_rk4d double precision;
  v_alley double precision;
  v_kind text;
  v_link int;
  v_n int;
  v_rows int := 0;
  v_daily int := 0;
  v_counted int := 0;
  v_unknown_bids text[] := '{}';
  v_unknown_names text[] := '{}';
  v_warnings text[] := '{}';
  v_date_re constant text := '^\d{4}-\d{2}-\d{2}$';
  v_order constant text[] := array['진행예정', '진행중', '완료'];
  v_frozen text[];       -- 완전 동결
  v_keep_dates text[];   -- 사람이 오늘 완료 처리: 상태·날짜만 동결
  v_cur public.boundaries;
  v_manual_today text[];  -- 사람이 이 p_day에 완료했고 그 행동이 이 run 요청 전 — 기록이 끝나면 manual_rk4_day = p_day
begin
  if p_run is null or p_day is null
     or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_typeof(p_daily) is distinct from 'array'
     or jsonb_typeof(p_counted) is distinct from 'array' then
    raise exception 'bad_request';
  end if;
  if not exists (select 1 from public.compute_runs where id = p_run) then
    raise exception 'not_found';
  end if;
  -- 도시 행을 잠가 같은 도시의 동시 기록을 한 줄로 세운다.
  perform 1 from public.cities where id = p_city for update;
  if not found then
    raise exception 'not_found';
  end if;

  -- 동결 목록은 쓰기 전 상태로 한 번에 정한다(아래 쓰기가 판정을 바꾸지 않게).
  select coalesce(array_agg(b.bid) filter (where not same_manual), '{}'), coalesce(array_agg(b.bid) filter (where same_manual), '{}')
    into v_frozen, v_keep_dates
    from (select b.bid,
                 public.manual_done_day(b) is not distinct from p_day as same_manual
            from public.boundaries as b
           where b.city_id = p_city and public.eff_status(b) = '완료'
             and not (b.status_auto = '완료' and b.done_auto_day = p_day)) as b;

  -- 이 run이 요청된 뒤의 완료 행동은 compute_targets가 못 봤을 수 있다 — 처리 표시 안 함(다음 계산이 다시, 멱등).
  select coalesce(array_agg(b.bid), '{}') into v_manual_today
    from public.boundaries as b
   where b.city_id = p_city and public.manual_done_day(b) = p_day
     and public.manual_done_at(b) <= (select r.requested_at from public.compute_runs as r where r.id = p_run);

  for v_el in select value from jsonb_array_elements(p_rows) loop
    -- 타입부터 확인하고 그다음에 캐스트한다 — 캐스트 오류는 500이 된다.
    if jsonb_typeof(v_el) is distinct from 'object'
       or jsonb_typeof(v_el -> 'bid') is distinct from 'string'
       or jsonb_typeof(v_el -> 'status') is distinct from 'string'
       or jsonb_typeof(v_el -> 'done_m') is distinct from 'number'
       or jsonb_typeof(v_el -> 'done_rk4_m') is distinct from 'number'
       or jsonb_typeof(coalesce(v_el -> 'start', 'null')) not in ('string', 'null')
       or jsonb_typeof(coalesce(v_el -> 'end', 'null')) not in ('string', 'null')
       or (v_el ->> 'start') !~ v_date_re or (v_el ->> 'end') !~ v_date_re then -- 'today'·'infinity'도 date로 캐스트된다
      raise exception 'bad_request';
    end if;
    v_bid := v_el ->> 'bid';
    v_status := v_el ->> 'status';
    begin
      v_done := (v_el ->> 'done_m')::double precision;
      v_rk4 := (v_el ->> 'done_rk4_m')::double precision;
      v_start := (v_el ->> 'start')::date;
      v_end := (v_el ->> 'end')::date;
    exception when numeric_value_out_of_range or invalid_datetime_format or datetime_field_overflow then
      raise exception 'bad_request';
    end;
    -- 러너가 두 합을 따로 더하므로 부동소수점 오차(rk4가 1e-12쯤 큼)로 도시 기록 전체가 실패하지 않게(리뷰 I3).
    if not (v_status = any (v_order)) or v_done < 0 or v_rk4 < 0 or v_rk4 > v_done + 1e-6 then
      raise exception 'bad_request';
    end if;
    v_rk4 := least(v_rk4, v_done);

    select * into v_cur from public.boundaries where city_id = p_city and bid = v_bid for update;
    if not found then
      v_unknown_bids := array_append(v_unknown_bids, v_bid);
      continue;
    end if;

    if v_bid = any (v_frozen) then
      if v_status is distinct from v_cur.status_auto or v_done is distinct from v_cur.done_m
         or v_rk4 is distinct from v_cur.done_rk4_m
         or (v_start is not null and v_start is distinct from v_cur.start_auto)
         or (v_end is not null and v_end is distinct from v_cur.end_auto) then
        if not (v_bid || ' 완료된 바운더리 — 계산값 무시' = any (v_warnings)) then -- 한 번의 기록에 바운더리당 한 번
          v_warnings := array_append(v_warnings, v_bid || ' 완료된 바운더리 — 계산값 무시');
        end if;
      end if;
      v_rows := v_rows + 1;
      continue;
    end if;
    if v_bid = any (v_keep_dates) then -- 상태·날짜는 그대로 두고 완료 연장만
      v_status := v_cur.status_auto;
      v_start := null;
      v_end := null;
    end if;

    -- set 식의 컬럼은 모두 갱신 전 값이다.
    update public.boundaries set
        status_auto = case when array_position(v_order, v_status) > array_position(v_order, status_auto)
                           then v_status else status_auto end,
        status_auto_at = case when array_position(v_order, v_status) > array_position(v_order, status_auto)
                              then now() else status_auto_at end,
        done_auto_day = case when v_status = '완료' and status_auto is distinct from '완료' then p_day else done_auto_day end,
        done_m = v_done,
        done_rk4_m = v_rk4,
        done_m_at = case when done_m is distinct from v_done or done_rk4_m is distinct from v_rk4
                         then now() else done_m_at end,
        start_auto = coalesce(v_start, start_auto),
        start_auto_at = case when v_start is distinct from start_auto and v_start is not null then now() else start_auto_at end,
        start_flag = case when v_start is distinct from start_auto and v_start is not null then '자동' else start_flag end,
        end_auto = coalesce(v_end, end_auto),
        end_auto_at = case when v_end is distinct from end_auto and v_end is not null then now() else end_auto_at end,
        end_flag = case when v_end is distinct from end_auto and v_end is not null then '자동' else end_flag end
      where city_id = p_city and bid = v_bid;
    if exists (select 1 from public.boundaries as b
                where b.city_id = p_city and b.bid = v_bid and public.eff_start(b) > public.eff_end(b)) then
      v_warnings := array_append(v_warnings, v_bid || ' 자동 시작일이 완료일보다 늦음');
    end if;
    v_rows := v_rows + 1;
  end loop;

  -- 같은 날 재계산은 그날 자동 기록을 지우고 다시 쓴다 — 빠진 조사자 줄이 남지 않게(리뷰 I2). 시트 줄은 upsert가 덮는다(예전 그대로).
  delete from public.daily_done where city_id = p_city and day = p_day;
  delete from public.daily_km where city_id = p_city and day = p_day and source = '자동';
  for v_el in select value from jsonb_array_elements(p_daily) loop
    if jsonb_typeof(v_el) is distinct from 'object'
       or jsonb_typeof(v_el -> 'name') is distinct from 'string'
       or jsonb_typeof(coalesce(v_el -> 'km', 'null')) not in ('number', 'null') -- 37차: null = 'done' 몫만(주행 기록 안 씀)
       or jsonb_typeof(v_el -> 'done_m') is distinct from 'number'
       or jsonb_typeof(coalesce(v_el -> 'main_m', 'null')) not in ('number', 'null')
       or jsonb_typeof(coalesce(v_el -> 'rk4_m', 'null')) not in ('number', 'null')
       or jsonb_typeof(coalesce(v_el -> 'alley_m', 'null')) not in ('number', 'null')
       or jsonb_typeof(v_el -> 'done_boundaries') is distinct from 'number' then
      raise exception 'bad_request';
    end if;
    begin
      v_km := (v_el ->> 'km')::double precision;
      v_done := (v_el ->> 'done_m')::double precision;
      v_dbs := (v_el ->> 'done_boundaries')::int;
      v_main := (v_el ->> 'main_m')::double precision;
      v_rk4d := (v_el ->> 'rk4_m')::double precision;
      v_alley := (v_el ->> 'alley_m')::double precision;
    exception when numeric_value_out_of_range or invalid_text_representation then -- 1.5개 같은 비정수도 여기
      raise exception 'bad_request';
    end;
    if v_km < 0 or v_done < 0 or v_dbs < 0 or v_main < 0 or v_rk4d < 0 or v_alley < 0 then -- null < 0 = null → 통과
      raise exception 'bad_request';
    end if;
    if not exists (select 1 from public.users where name = v_el ->> 'name') then
      v_unknown_names := array_append(v_unknown_names, v_el ->> 'name');
      continue;
    end if;

    if v_km is not null then
      insert into public.daily_km (city_id, day, name, km, source)
      values (p_city, p_day, v_el ->> 'name', v_km, '자동')
      on conflict (city_id, day, name) do update set km = excluded.km, source = excluded.source;
    end if;
    insert into public.daily_done (city_id, day, name, done_m, done_boundaries, main_m, rk4_m, alley_m)
    values (p_city, p_day, v_el ->> 'name', v_done, v_dbs, v_main, v_rk4d, v_alley)
    on conflict (city_id, day, name) do update set done_m = excluded.done_m, done_boundaries = excluded.done_boundaries,
      main_m = excluded.main_m, rk4_m = excluded.rk4_m, alley_m = excluded.alley_m;
    v_daily := v_daily + 1;
  end loop;

  -- 동결된 바운더리의 그날 센 링크는 남긴다(지난 날 재계산이 완료된 바운더리 기록을 지우지 않게).
  delete from public.counted_links where city_id = p_city and first_day = p_day and not (bid = any (v_frozen));
  for v_el in select value from jsonb_array_elements(p_counted) loop
    if jsonb_typeof(v_el) is distinct from 'object'
       or jsonb_typeof(v_el -> 'kind') is distinct from 'string'
       or jsonb_typeof(v_el -> 'link_idx') is distinct from 'number'
       or jsonb_typeof(v_el -> 'bid') is distinct from 'string'
       or jsonb_typeof(coalesce(v_el -> 'name', 'null')) not in ('string', 'null')
       or jsonb_typeof(v_el -> 'reason') is distinct from 'string' then
      raise exception 'bad_request';
    end if;
    v_kind := v_el ->> 'kind';
    begin
      v_link := (v_el ->> 'link_idx')::int;
    exception when numeric_value_out_of_range or invalid_text_representation then
      raise exception 'bad_request';
    end;
    if v_kind not in ('alley', 'main') or (v_el ->> 'reason') not in ('rst', 'gps', 'done') then
      raise exception 'bad_request';
    end if;
    if (v_el ->> 'bid') = any (v_frozen) then
      if not ((v_el ->> 'bid') || ' 완료된 바운더리 — 계산값 무시' = any (v_warnings)) then
        v_warnings := array_append(v_warnings, (v_el ->> 'bid') || ' 완료된 바운더리 — 계산값 무시');
      end if;
      continue;
    end if;

    insert into public.counted_links (city_id, kind, link_idx, bid, first_day, name, reason)
    values (p_city, v_kind, v_link, v_el ->> 'bid', p_day, v_el ->> 'name', v_el ->> 'reason')
    on conflict do nothing;
    get diagnostics v_n = row_count;
    v_counted := v_counted + v_n;
  end loop;

  update public.cities set last_processed_day = greatest(last_processed_day, p_day) where id = p_city;
  -- 한 트랜잭션 — 도시 기록이 실패하면 이 표시도 안 남아 다음 계산이 그 날을 다시 한다.
  update public.boundaries set manual_rk4_day = p_day
   where city_id = p_city and bid = any (v_manual_today) and manual_rk4_day is distinct from p_day;

  return jsonb_build_object(
    'rows', v_rows, 'daily', v_daily, 'counted', v_counted,
    'unknown_bids', to_jsonb(v_unknown_bids), 'unknown_names', to_jsonb(v_unknown_names), 'warnings', to_jsonb(v_warnings));
end;
$$;

-- ---- 사용자 역할: 관리자(따로 — 소유자 규칙 그대로) + 조사자/현장 조사자 ----

-- 20261104000400 app_me + is_field.
create or replace function public.app_me(p_actor text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.users;
begin
  select * into r from public.users as u where u.name = p_actor and u.active;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('name', r.name, 'is_admin', r.is_admin, 'is_surveyor', r.is_surveyor, 'owner', r.is_owner,
                            'is_field', r.is_surveyor and r.is_field);
end;
$$;

-- 20261103000400 app_user_row + is_field.
create or replace function public.app_user_row(p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  return (
    select jsonb_build_object('name', u.name, 'is_admin', u.is_admin, 'is_surveyor', u.is_surveyor, 'active', u.active,
                              'is_field', u.is_field)
      from public.users as u where u.name = p_name
  );
end;
$$;

-- 20261105000900 app_users + is_field.
create or replace function public.app_users(p_actor text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;

  return jsonb_build_object('users', coalesce(
    (select jsonb_agg(jsonb_build_object(
        'name', u.name, 'is_admin', u.is_admin, 'is_surveyor', u.is_surveyor, 'active', u.active, 'is_field', u.is_field)
        order by u.name collate "C")
       from public.users as u where not u.hidden),
    '[]'::jsonb));
end;
$$;

-- 20261105000900 app_user_save 본문 + p_is_field(현장 조사자). null = 그대로(새 사람은 false). 현장 조사자는 조사자여야 한다 —
-- 조사자를 끄며 현장 조사자를 켜면 bad_request, 조사자를 끄면(p_is_field null) 현장 조사자도 꺼진다.
-- 인자가 하나 늘어 시그니처가 바뀐다 — 옛 7인자 함수는 지운다(겹쳐 남으면 PostgREST가 헷갈린다). 기본값이 있어 Edge를 나중에
-- 배포해도 옛 호출(7개 이름 인자)이 그대로 맞는다.
drop function if exists public.app_user_save(text, text, boolean, boolean, boolean, text, boolean);
create function public.app_user_save(
  p_actor text, p_name text, p_is_admin boolean, p_is_surveyor boolean, p_active boolean, p_pin_entry text,
  p_create_only boolean, p_is_field boolean default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.users;
  v_other_admins int;
  v_owner boolean;
  v_exists boolean;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  v_owner := public.is_owner(p_actor);
  if not v_owner and p_is_admin then
    raise exception 'forbidden';
  end if;
  if p_is_field and not p_is_surveyor then
    raise exception 'bad_request';
  end if;

  -- for update: 동시에 다른 관리자 해제 요청이 겹쳐도 "마지막 활성 관리자" 수를 잘못 세지 않게 행을 잠근다.
  select * into v_row from public.users where name = p_name for update;
  v_exists := found;
  -- 숨은 계정(admin)은 [추가]에서 '이미 있음'으로도 드러나지 않게 이름 규칙 오류처럼 돌려준다.
  if v_exists and p_create_only and v_row.hidden then
    raise exception 'bad_request';
  end if;
  if v_exists and p_create_only then
    raise exception 'conflict'; -- [추가]는 기존 사람을 절대 덮어쓰지 않는다
  end if;

  if v_exists then
    if v_row.is_owner and (not p_is_admin or not p_active) then
      raise exception 'forbidden';
    end if;
    if not v_owner and v_row.is_admin then
      raise exception 'forbidden';
    end if;
  end if;

  if p_name = p_actor and (not p_is_admin or not p_active) then
    raise exception 'conflict';
  end if;

  if v_exists then
    -- 방어로 남긴다(20261103000400_admin.sql 주석 참고 — 지금 구조에선 실제로 걸리지 않는다).
    if v_row.active and v_row.is_admin and (not p_is_admin or not p_active) then
      select count(*) into v_other_admins from public.users
       where name <> p_name and active and is_admin;
      if v_other_admins = 0 then
        raise exception 'conflict';
      end if;
    end if;

    update public.users set
        is_admin = p_is_admin,
        is_surveyor = p_is_surveyor,
        is_field = p_is_surveyor and coalesce(p_is_field, is_field),
        active = p_active,
        pin_entry = coalesce(p_pin_entry, pin_entry)
      where name = p_name;
  else
    if p_pin_entry is null then
      raise exception 'bad_request';
    end if;
    insert into public.users (name, pin_entry, is_admin, is_surveyor, active, is_field)
    values (p_name, p_pin_entry, p_is_admin, p_is_surveyor, p_active, p_is_surveyor and coalesce(p_is_field, false))
    on conflict (name) do nothing;
    if not found then
      raise exception 'conflict';
    end if;
  end if;

  return public.app_user_row(p_name);
end;
$$;

-- ---- 현장 완료(비고 체크·업로더 창) ----

-- p_done = 체크/해제(해제하면 field_done_manual_off — 다시 자동 체크 안 함). 관리자 또는 그 바운더리 담당 조사자. 체크는 담당자가 현장 조사자일 때만(해제는 언제나 — 담당이 바뀐 뒤 정리).
-- p_day = 업로더 창에서 고른 날(오늘−7 ~ 오늘, null = 지금). 지난 날이면 그 날 리야드 12:00으로 남긴다.
create function public.app_set_field_done(p_actor text, p_city bigint, p_bid text, p_done boolean, p_day date, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
begin
  if p_done is null or p_today is null or (p_day is not null and (p_day > p_today or p_day < p_today - 7)) then
    raise exception 'bad_request';
  end if;
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee is not distinct from p_actor) then
    raise exception 'forbidden';
  end if;
  if p_done and not public.is_field(v_row.assignee) then
    raise exception 'bad_request';
  end if;
  update public.boundaries set
      field_done = p_done,
      field_done_at = case when not p_done then null
                           when p_day is null or p_day = p_today then now()
                           else (p_day + time '12:00') at time zone 'Asia/Riyadh' end,
      field_done_by = case when p_done then p_actor end,
      -- 37차 A3-2·A4-2: 사람이 끄면(현황 비고 칸) 그 바운더리는 다시 자동 체크하지 않는다
      field_done_manual_off = field_done_manual_off or not p_done
    where city_id = p_city and bid = p_bid;
  return public.app_boundary_row(p_city, p_bid);
end;
$$;

-- 업로더 창 [바운더리 완료] 목록: 도시 목록 + 고른 도시(없으면 내가 담당한 바운더리가 있는 첫 도시, 그것도 없으면 첫 도시)에서
-- 내가 담당한 바운더리(관리자는 그 도시 전부) 중 상태가 완료 아닌 것. field = 담당자가 현장 조사자(창에서 [현장 완료] 체크 —
-- 이미 체크된 것은 field_done으로 보여만 준다), 아니면 [완료] 고르기. field_done·video_done = 영상 조사 질문(A2-3)용.
create function public.app_uploader_boundaries(p_actor text, p_city_id bigint, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_admin boolean;
  v_city bigint;
begin
  v_me := public.app_me(p_actor);
  v_admin := public.is_admin(p_actor);
  if p_city_id is not null then
    if not exists (select 1 from public.cities where id = p_city_id) then
      raise exception 'not_found';
    end if;
    v_city := p_city_id;
  else
    v_city := coalesce((select min(b.city_id) from public.boundaries as b where b.assignee = p_actor),
                       (select min(c.id) from public.cities as c));
  end if;
  return jsonb_build_object(
    'me', v_me,
    'today', p_today,
    'cities', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c),
                       '[]'::jsonb),
    'city_id', v_city,
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object('bid', b.bid, 'kind', b.kind, 'assignee', b.assignee, 'status', b.status,
                                           'field', b.assignee_field, 'field_done', b.field_done, 'video_done', b.video_done)
                         order by b.bid collate "C")
         from public.v_boundaries as b
        where b.city_id = v_city and (v_admin or b.assignee = p_actor)
          and b.status <> '완료'),
      '[]'::jsonb));
end;
$$;

-- 사람 완료를 고른 날(p_day, 오늘−7 ~ 오늘)로: app_set_status '완료'(빈 시작일·완료일을 p_day로 채움) + 지난 날이면 manual_done_on으로
-- 그 날을 사람 완료일로 남겨 다음 계산이 그 날을 다시 계산한다(늦은 완료 따라잡기, 20261105001100 — 그 날 RK4 전체가 담당자 몫).
-- 권한은 app_set_status(관리자 또는 담당 조사자). 이미 사람 완료였으면 아무것도 안 바꾼다(그 완료일 그대로).
create function public.app_complete_on(p_actor text, p_city bigint, p_bid text, p_day date, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_was boolean;
begin
  if p_day is null or p_today is null or p_day > p_today or p_day < p_today - 7 then
    raise exception 'bad_request';
  end if;
  select manual_done into v_was from public.boundaries where city_id = p_city and bid = p_bid;
  if not found then
    raise exception 'not_found';
  end if;
  perform public.app_set_status(p_actor, p_city, p_bid, '완료', p_day);
  if not v_was then
    update public.boundaries set manual_done_on = p_day, manual_done_on_at = status_manual_at
     where city_id = p_city and bid = p_bid and status_manual = '완료';
  end if;
  return public.app_boundary_row(p_city, p_bid);
end;
$$;

-- 영상 조사 완료(영상 조사 현황): 관리자 또는 담당 조사자(A3-1 — 바운더리 사람 완료와 같은 권한, 메모는 누구나). 완료는 현장 완료된 바운더리만, p_day = 고른 날(오늘보다 뒤 안 됨,
-- null = 오늘). 되돌리기(p_done false)는 언제나. 바운더리 상태는 건드리지 않는다(같이 완료하려면 화면이 app_complete_on도 부른다).
create function public.app_set_video_done(p_actor text, p_city bigint, p_bid text, p_done boolean, p_day date, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
begin
  if p_done is null or p_today is null or p_day > p_today or p_day < p_today - 7 then -- 바운더리 완료(complete_on)와 같은 범위
    raise exception 'bad_request';
  end if;
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  -- 37차 A3-1: 바운더리 사람 완료와 같은 권한 — 관리자 또는 담당 조사자
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee is not distinct from p_actor) then
    raise exception 'forbidden';
  end if;
  if p_done and not v_row.field_done then
    raise exception 'bad_request';
  end if;
  update public.boundaries set video_done = p_done,
                               video_done_at = case when p_done then coalesce(p_day, p_today) end,
                               video_done_by = case when p_done then p_actor end
   where city_id = p_city and bid = p_bid;
  return public.app_boundary_row(p_city, p_bid);
end;
$$;

-- 업로더 창 [바운더리 완료] 적용: 고른 바운더리마다 — 담당자가 현장 조사자면 현장 완료(app_set_field_done), 아니면 p_day로 사람 완료
-- (app_complete_on). p_video = 영상 조사 목록에 있는(현장 완료·영상 조사 안 끝남) 바운더리를 완료할 때 영상 조사도 같은 날 완료
-- (화면이 물어 본 답). 권한은 각 함수가 바운더리마다 본다. 바운더리 하나가 실패해도 나머지는 한다 —
-- {done:[bid], failed:[{bid, error}], video:[bid], video_failed:[{bid, error}]} (영상 조사만 실패해도 바운더리 완료는 남는다).
create function public.app_boundaries_finish(p_actor text, p_city bigint, p_bids text[], p_day date, p_today date,
                                             p_video boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bid text;
  v_row public.boundaries;
  v_done text[] := '{}';
  v_failed jsonb := '[]'::jsonb;
  v_video text[] := '{}';
  v_video_failed jsonb := '[]'::jsonb;
begin
  if p_bids is null or cardinality(p_bids) = 0 or cardinality(p_bids) > 500 or p_day is null or p_today is null
     or p_day > p_today or p_day < p_today - 7 then
    raise exception 'bad_request';
  end if;
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  for v_bid in select distinct x from unnest(p_bids) as x order by x loop
    begin
      select * into v_row from public.boundaries where city_id = p_city and bid = v_bid;
      if not found then
        raise exception 'not_found';
      end if;
      if public.is_field(v_row.assignee) then
        if not v_row.field_done then -- 이미 체크된 것은 그대로(누가·언제 체크했는지 안 덮는다)
          perform public.app_set_field_done(p_actor, p_city, v_bid, true, p_day, p_today);
        end if;
      else
        perform public.app_complete_on(p_actor, p_city, v_bid, p_day, p_today);
      end if;
      v_done := array_append(v_done, v_bid);
    exception when others then -- 이 바운더리만 되돌리고 계속(블록 안 쓰기는 저장점으로 되돌아간다)
      v_failed := v_failed || jsonb_build_object('bid', v_bid, 'error',
        case when sqlerrm in ('forbidden', 'not_found', 'bad_request') then sqlerrm else 'internal' end);
      continue;
    end;
    if p_video and not public.is_field(v_row.assignee) and v_row.field_done and not v_row.video_done then
      begin
        perform public.app_set_video_done(p_actor, p_city, v_bid, true, p_day, p_today);
        v_video := array_append(v_video, v_bid);
      exception when others then
        v_video_failed := v_video_failed || jsonb_build_object('bid', v_bid, 'error',
          case when sqlerrm in ('forbidden', 'not_found', 'bad_request') then sqlerrm else 'internal' end);
      end;
    end if;
  end loop;
  return jsonb_build_object('done', to_jsonb(v_done), 'failed', v_failed, 'video', to_jsonb(v_video), 'video_failed', v_video_failed);
end;
$$;

-- ---- 영상 조사 메모(영상 조사 현황) ----
-- 활성 조사자·관리자 누구나. 빈 글(공백만) = 지우기. 1000자까지. 현장 완료를 해제해도 메모는 남는다.
create function public.app_set_video_note(p_actor text, p_city bigint, p_bid text, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_note text := nullif(btrim(p_note), '');
begin
  if not public.is_admin(p_actor) and not public.is_surveyor(p_actor) then
    raise exception 'forbidden';
  end if;
  if length(v_note) > 1000 then
    raise exception 'bad_request';
  end if;
  update public.boundaries set video_note = v_note,
                               video_note_by = case when v_note is null then null else p_actor end,
                               video_note_at = case when v_note is null then null else now() end
   where city_id = p_city and bid = p_bid;
  if not found then
    raise exception 'not_found';
  end if;
  return public.app_boundary_row(p_city, p_bid);
end;
$$;

-- ---- 현장 완료 자동 체크(러너 — 엔진 field_checks) ----
-- 37차 A3-2·A5: 담당자가 그날 새로 연 rst를 올렸고 앞 날부터 진행 중인 그 사람 현장 조사자 바운더리 — [현장 완료]를 '자동'으로, 그 날
-- 리야드 12:00. 아직 안 됐고, 사람이 끈 적 없고(field_done_manual_off), 담당자가 지금도 현장 조사자일 때만. 영상 조사 현황으로 넘기기만
-- 하고 연장·상태·날짜는 안 건드린다(A5-1). 다시 불러도 같다. 반환 = 체크한 바운더리 수.
create function public.compute_field_check(p_city bigint, p_day date, p_bids text[])
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
begin
  if p_city is null or p_day is null or p_bids is null then
    raise exception 'bad_request';
  end if;
  update public.boundaries set field_done = true, field_done_at = (p_day + time '12:00') at time zone 'Asia/Riyadh',
                               field_done_by = '자동'
   where city_id = p_city and bid = any (p_bids) and not field_done and not field_done_manual_off and public.is_field(assignee);
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function public.compute_field_check(bigint, date, text[]) from public, anon, authenticated;
grant execute on function public.compute_field_check(bigint, date, text[]) to service_role;
revoke all on function public.app_set_video_note(text, bigint, text, text) from public, anon, authenticated;
revoke all on function public.app_complete_on(text, bigint, text, date, date) from public, anon, authenticated;
revoke all on function public.app_set_video_done(text, bigint, text, boolean, date, date) from public, anon, authenticated;
grant execute on function public.app_complete_on(text, bigint, text, date, date) to service_role;
grant execute on function public.app_set_video_done(text, bigint, text, boolean, date, date) to service_role;
grant execute on function public.app_set_video_note(text, bigint, text, text) to service_role;
revoke all on function public.app_user_save(text, text, boolean, boolean, boolean, text, boolean, boolean) from public, anon, authenticated;
revoke all on function public.app_set_field_done(text, bigint, text, boolean, date, date) from public, anon, authenticated;
revoke all on function public.app_uploader_boundaries(text, bigint, date) from public, anon, authenticated;
revoke all on function public.app_boundaries_finish(text, bigint, text[], date, date, boolean) from public, anon, authenticated;
grant execute on function public.app_user_save(text, text, boolean, boolean, boolean, text, boolean, boolean) to service_role;
grant execute on function public.app_set_field_done(text, bigint, text, boolean, date, date) to service_role;
grant execute on function public.app_uploader_boundaries(text, bigint, date) to service_role;
grant execute on function public.app_boundaries_finish(text, bigint, text[], date, date, boolean) to service_role;
