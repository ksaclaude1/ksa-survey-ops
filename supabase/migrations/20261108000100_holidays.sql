-- 43차 휴무일(사용자 2026-11-08 "admin 설정에서 휴무날 선택할 수 있게"). settings 'holidays' =
--   {"weekly": [0..6 요일, 0=일], "dates": [{"day": "YYYY-MM-DD", "note": "짧은 메모"}]}  — 기본 = 일·월(지금까지의 규칙).
-- 관리자만 settings_set으로 쓰고(app_settings_set + 'holidays'), 누구나 대시보드 응답 holidays로 읽는다.
-- 휴무일은 앞으로의 배분·화면 표시만 바꾼다 — 지난 기록(submissions·daily_done·boundaries.week)은 건드리지 않는다.
-- 함께: 지난 날짜로 조사DB를 올리면(43차 3) 그날을 다시 계산한다 — compute_past_start.
insert into public.settings (key, value) values ('holidays', '{"weekly": [0, 1], "dates": []}')
on conflict (key) do nothing;

-- 설정 행이 없거나 모양이 틀리면 기본(화면 lib/holidays.js holidaysOf도 한 번 더 본다).
create function public.holidays_value() returns jsonb
language sql stable
set search_path = public
as $$
  select coalesce(
    (select s.value from public.settings as s
      where s.key = 'holidays' and jsonb_typeof(s.value) = 'object'
        and jsonb_typeof(s.value -> 'weekly') = 'array' and jsonb_typeof(s.value -> 'dates') = 'array'),
    '{"weekly": [0, 1], "dates": []}'::jsonb)
$$;
revoke all on function public.holidays_value() from public, anon, authenticated;

-- 20261105001000_map_settings.sql app_settings_set 본문 + 'holidays'.
create or replace function public.app_settings_set(p_actor text, p_key text, p_value jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_key = 'deadline' then
    if jsonb_typeof(p_value) is distinct from 'string'
       or (p_value #>> '{}') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
      raise exception 'bad_request';
    end if;
  elsif p_key = 'map_style' then
    if jsonb_typeof(p_value) is distinct from 'object' or length(p_value::text) > 4000 then
      raise exception 'bad_request';
    end if;
  elsif p_key = 'holidays' then
    -- 모양은 TS(app.ts holidaysArg)가 엄격하게(요일 0~6 중복 없음·날짜·메모 40자·200개). 여기선 겉모양만.
    if jsonb_typeof(p_value) is distinct from 'object' or jsonb_typeof(p_value -> 'weekly') is distinct from 'array'
       or jsonb_typeof(p_value -> 'dates') is distinct from 'array' or length(p_value::text) > 20000 then
      raise exception 'bad_request';
    end if;
  elsif p_key = 'maps_api_key' then
    if jsonb_typeof(p_value) is distinct from 'string' or (p_value #>> '{}') !~ '^[A-Za-z0-9_-]{0,100}$' then
      raise exception 'bad_request';
    end if;
  else
    raise exception 'bad_request';
  end if;

  insert into public.settings (key, value) values (p_key, p_value)
  on conflict (key) do update set value = excluded.value;
  return jsonb_build_object('key', p_key, 'value', p_value);
end;
$$;

-- 20261107000200_rk4_field.sql app_dashboard 본문 + holidays(43차 — 누구나 읽는다).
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
      || jsonb_build_object('holidays', public.holidays_value())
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
  ) || jsonb_build_object('holidays', public.holidays_value())
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261107000200_rk4_field.sql app_dashboard_light 본문 + holidays(43차 — 누구나 읽는다).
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
      || jsonb_build_object('holidays', public.holidays_value())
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
  ) || jsonb_build_object('holidays', public.holidays_value())
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 43차 3: 지난 날(리야드 오늘−6 ~ 어제 — 계산용 rst 7일 보관, app_compute_request와 같은 창)로 올린 뒤 그날 다시 계산.
-- compute_auto_start(전원 제출일 때만)와 달리 전원 검사 없이 — 한 사람이 그날 자료를 고쳐 올려도 그날 계산이 따라간다.
-- 30분 안에 그날 대기 run이 있으면 새로 안 만든다(같은 잠금). p_today = Edge가 넘기는 리야드 오늘(다른 app_*와 같게).
-- 범위 밖(오늘·미래·7일 넘음)이면 null — 부르는 쪽은
-- 그때 compute_auto_start로 간다. 'late' = 늦은 업로드(러너는 늘 --replay-forward로 뒤 날까지 다시).
create function public.compute_past_start(p_day date, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_day is null or p_today is null or p_day >= p_today or p_day < p_today - 6 then
    return null;
  end if;
  perform pg_advisory_xact_lock(hashtext('compute_auto_start'));
  if exists (select 1 from public.compute_runs as r
              where r.day = p_day and r.status = 'queued' and r.requested_at > now() - interval '30 minutes') then
    return null;
  end if;
  return jsonb_build_object('run_id', public.compute_run_start(p_day, 'late', null), 'reason', 'late');
end;
$$;
revoke all on function public.compute_past_start(date, date) from public, anon, authenticated;
grant execute on function public.compute_past_start(date, date) to service_role;

-- 43차 리뷰 C1: 러너가 rst 보관 창(오늘−6) 밖의 날을 받으면 아무것도 안 쓰고 'skipped'(+ 이유)로 닫는다 — 실패가 아니라 일부러 안 함.
alter table public.compute_runs drop constraint if exists compute_runs_status_check;
alter table public.compute_runs add constraint compute_runs_status_check
  check (status in ('queued', 'running', 'ok', 'failed', 'skipped'));

-- 20261105000200_compute_record.sql compute_run_finish 본문 + 'skipped'.
create or replace function public.compute_run_finish(p_run bigint, p_status text, p_warnings jsonb, p_error text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_status is null or p_status not in ('running', 'ok', 'failed', 'skipped')
     or jsonb_typeof(coalesce(p_warnings, '[]')) is distinct from 'array' then
    raise exception 'bad_request';
  end if;
  update public.compute_runs
     set status = p_status,
         warnings = coalesce(p_warnings, '[]'),
         error = p_error,
         finished_at = case when p_status = 'running' then null else now() end
   where id = p_run and status in ('queued', 'running');
  if not found then
    -- 끝난 run을 다시 열거나 덮어쓰지 않는다
    if exists (select 1 from public.compute_runs where id = p_run) then
      raise exception 'stale';
    end if;
    raise exception 'not_found';
  end if;
end;
$$;
