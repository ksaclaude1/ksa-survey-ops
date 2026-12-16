-- Plan 4 T2: 매일 계산의 읽기(compute_targets)·쓰기(compute_record)·실행 기록(compute_runs) RPC.
-- compute_* 는 Actions 러너가 서비스 키로 직접 부른다(TS 검증 없음) — jsonb 모양을 여기서 전부 보고, 틀리면 'bad_request'.
-- raise는 트랜잭션 전체를 되돌린다 = 도시 하나의 기록은 전부 아니면 0건(spec §5-3).
-- engine_record(20261103000800)는 더 이상 쓰지 않는다 — 그대로 둔다.

-- 조사자별 그날 완료 현황(Task 9 화면 "일일 조사 완료 현황"). 같은 날 재계산은 덮어쓴다.
create table public.daily_done (
  city_id bigint references public.cities on delete cascade,
  day date,
  name text references public.users (name),
  done_m double precision not null check (done_m >= 0),
  done_boundaries int not null check (done_boundaries >= 0),
  primary key (city_id, day, name)
);
alter table public.daily_done enable row level security;
revoke all on public.daily_done from public, anon, authenticated;

-- 계산 대상: 모든 도시·바운더리(자동 값과 사람 완료 여부) + 그날 제출 + 그 전날까지 센 링크.
-- 그날(p_day) 센 링크는 빼고 준다 — 재계산이 그날 것을 다시 만든다(compute_record가 지우고 다시 넣음).
-- 다른 날(뒤 날짜 포함) 센 링크는 다 준다: 지난 날을 다시 계산해도 이미 센 링크를 또 세지 않는다(두 날에 겹치지 않게).
-- "처음 센 날" = 처음 기록된 날 — 지난 날 재계산이 그 링크를 더 이른 날로 옮기지는 않는다(리뷰 I1, 받아들임).
create function public.compute_targets(p_day date)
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
                'manual_done', b.manual_done,
                'manual_day', (b.manual_at at time zone 'Asia/Riyadh')::date) order by b.bid collate "C")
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
          'city_id', k.city_id, 'kind', k.kind, 'link_idx', k.link_idx, 'bid', k.bid, 'first_day', k.first_day)
          order by k.city_id, k.kind, k.link_idx)
         from public.counted_links as k where k.first_day <> p_day),
      '[]'::jsonb));
end;
$$;

-- 도시 하나의 그날 계산 결과를 한 트랜잭션으로 쓴다.
-- p_rows[]    {bid, status, done_m, start, end}: status_auto는 올리기만, done_m은 바뀔 때만 값+done_m_at,
--             start/end(null = "바꿀 것 없음")는 start_auto/end_auto와 다를 때만 값+*_auto_at+flag '자동'.
--             자동 at을 값이 바뀔 때만 찍어야 사람이 나중에 고친 날짜가 같은 자동 값에 지지 않는다(spec §7).
--             length_m(총 연장)은 건드리지 않는다(spec §6).
-- p_daily[]   {name, km, done_m, done_boundaries}: daily_km(source '자동')·daily_done upsert.
-- p_counted[] {kind, link_idx, bid, name, reason}: 그날 센 링크를 지우고 다시 넣는다(멱등). 이미 다른 날 센 링크는
--             on conflict do nothing으로 그날 것이 된다 = 처음 센 날이 이긴다.
-- 자동 날짜로 보이는 시작일 > 완료일이 되면 막지 않고 warnings에 남긴다(도시 하나가 통째로 실패하지 않게).
-- 없는 bid는 unknown_bids, users에 없는 이름은 unknown_names에 모으고 건너뛴다(engine_record와 같은 규칙).
create function public.compute_record(p_run bigint, p_city bigint, p_day date, p_rows jsonb, p_daily jsonb, p_counted jsonb)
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
  v_start date;
  v_end date;
  v_km double precision;
  v_dbs int;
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

  for v_el in select value from jsonb_array_elements(p_rows) loop
    -- 타입부터 확인하고 그다음에 캐스트한다 — 캐스트 오류는 500이 된다.
    if jsonb_typeof(v_el) is distinct from 'object'
       or jsonb_typeof(v_el -> 'bid') is distinct from 'string'
       or jsonb_typeof(v_el -> 'status') is distinct from 'string'
       or jsonb_typeof(v_el -> 'done_m') is distinct from 'number'
       or jsonb_typeof(coalesce(v_el -> 'start', 'null')) not in ('string', 'null')
       or jsonb_typeof(coalesce(v_el -> 'end', 'null')) not in ('string', 'null')
       or (v_el ->> 'start') !~ v_date_re or (v_el ->> 'end') !~ v_date_re then -- 'today'·'infinity'도 date로 캐스트된다
      raise exception 'bad_request';
    end if;
    v_bid := v_el ->> 'bid';
    v_status := v_el ->> 'status';
    begin
      v_done := (v_el ->> 'done_m')::double precision;
      v_start := (v_el ->> 'start')::date;
      v_end := (v_el ->> 'end')::date;
    exception when numeric_value_out_of_range or invalid_datetime_format or datetime_field_overflow then
      raise exception 'bad_request';
    end;
    if not (v_status = any (v_order)) or v_done < 0 then
      raise exception 'bad_request';
    end if;

    perform 1 from public.boundaries where city_id = p_city and bid = v_bid for update;
    if not found then
      v_unknown_bids := array_append(v_unknown_bids, v_bid);
      continue;
    end if;

    -- set 식의 컬럼은 모두 갱신 전 값이다.
    update public.boundaries set
        status_auto = case when array_position(v_order, v_status) > array_position(v_order, status_auto)
                           then v_status else status_auto end,
        done_m = v_done,
        done_m_at = case when done_m is distinct from v_done then now() else done_m_at end,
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
       or jsonb_typeof(v_el -> 'km') is distinct from 'number'
       or jsonb_typeof(v_el -> 'done_m') is distinct from 'number'
       or jsonb_typeof(v_el -> 'done_boundaries') is distinct from 'number' then
      raise exception 'bad_request';
    end if;
    begin
      v_km := (v_el ->> 'km')::double precision;
      v_done := (v_el ->> 'done_m')::double precision;
      v_dbs := (v_el ->> 'done_boundaries')::int;
    exception when numeric_value_out_of_range or invalid_text_representation then -- 1.5개 같은 비정수도 여기
      raise exception 'bad_request';
    end;
    if v_km < 0 or v_done < 0 or v_dbs < 0 then
      raise exception 'bad_request';
    end if;
    if not exists (select 1 from public.users where name = v_el ->> 'name') then
      v_unknown_names := array_append(v_unknown_names, v_el ->> 'name');
      continue;
    end if;

    insert into public.daily_km (city_id, day, name, km, source)
    values (p_city, p_day, v_el ->> 'name', v_km, '자동')
    on conflict (city_id, day, name) do update set km = excluded.km, source = excluded.source;
    insert into public.daily_done (city_id, day, name, done_m, done_boundaries)
    values (p_city, p_day, v_el ->> 'name', v_done, v_dbs)
    on conflict (city_id, day, name) do update set done_m = excluded.done_m, done_boundaries = excluded.done_boundaries;
    v_daily := v_daily + 1;
  end loop;

  delete from public.counted_links where city_id = p_city and first_day = p_day;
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

    insert into public.counted_links (city_id, kind, link_idx, bid, first_day, name, reason)
    values (p_city, v_kind, v_link, v_el ->> 'bid', p_day, v_el ->> 'name', v_el ->> 'reason')
    on conflict do nothing;
    get diagnostics v_n = row_count;
    v_counted := v_counted + v_n;
  end loop;

  update public.cities set last_processed_day = greatest(last_processed_day, p_day) where id = p_city;

  return jsonb_build_object(
    'rows', v_rows, 'daily', v_daily, 'counted', v_counted,
    'unknown_bids', to_jsonb(v_unknown_bids), 'unknown_names', to_jsonb(v_unknown_names), 'warnings', to_jsonb(v_warnings));
end;
$$;

-- 실행 기록. 러너·관리자 버튼이 start, 러너가 finish('running'은 시작 표시, ok/failed는 끝 + finished_at).
-- finish는 queued/running인 run만(끝난 run은 'stale').
create function public.compute_run_start(p_day date, p_reason text, p_by text)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id bigint;
begin
  if p_day is null or p_reason is null or p_reason not in ('all_done', 'deadline', 'manual', 'late') then
    raise exception 'bad_request';
  end if;
  insert into public.compute_runs (day, reason, status, requested_by) values (p_day, p_reason, 'queued', p_by)
  returning id into v_id;
  return v_id;
end;
$$;

create function public.compute_run_finish(p_run bigint, p_status text, p_warnings jsonb, p_error text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_status is null or p_status not in ('running', 'ok', 'failed')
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

-- 도시 설정 "메인도로 계산 방식"(spec §6-1). 다음 계산부터 적용.
create function public.app_city_set_main_calc(p_actor text, p_city bigint, p_mode text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_mode is null or p_mode not in ('rst', 'gps') then
    raise exception 'bad_request';
  end if;
  update public.cities set main_calc = p_mode where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('main_calc', p_mode);
end;
$$;

-- 관리자 [다시 계산]: run 하나를 'manual'로 만들고 id를 준다(dispatch는 Edge). rst는 7일 보관이라
-- 리야드 오늘−6일보다 이전, 그리고 아직 오지 않은 날은 bad_request.
create function public.app_compute_request(p_actor text, p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := (now() at time zone 'Asia/Riyadh')::date;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_day is null or p_day < v_today - 6 or p_day > v_today then
    raise exception 'bad_request';
  end if;
  return jsonb_build_object('run_id', public.compute_run_start(p_day, 'manual', p_actor));
end;
$$;

-- app_dashboard: 20261104000900_kind_period.sql(마지막 정의)의 본문 + last_run·main_calc·daily_done(최근 14일).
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
                                           'finished_at', r.finished_at)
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
      'boundaries', '[]'::jsonb, 'daily', '[]'::jsonb, 'daily_done', '[]'::jsonb);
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
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_today),
      '[]'::jsonb),
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'bid', b.bid, 'kind', b.kind, 'week', b.week, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
          'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m, 'manual_done', b.manual_done,
          'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
          'note', b.note) order by b.bid collate "C")
         from public.v_boundaries as b where b.city_id = v_city.id),
      '[]'::jsonb),
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.day desc, d.name collate "C")
         from public.daily_km as d where d.city_id = v_city.id),
      '[]'::jsonb),
    'daily_done', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'done_m', d.done_m, 'done_boundaries', d.done_boundaries)
                        order by d.day desc, d.name collate "C")
         from public.daily_done as d where d.city_id = v_city.id and d.day > p_today - 14 and d.day <= p_today),
      '[]'::jsonb)
  );
end;
$$;

revoke all on function public.compute_targets(date) from public, anon, authenticated;
revoke all on function public.compute_record(bigint, bigint, date, jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.compute_run_start(date, text, text) from public, anon, authenticated;
revoke all on function public.compute_run_finish(bigint, text, jsonb, text) from public, anon, authenticated;
revoke all on function public.app_city_set_main_calc(text, bigint, text) from public, anon, authenticated;
revoke all on function public.app_compute_request(text, date) from public, anon, authenticated;
grant execute on function public.compute_targets(date) to service_role;
grant execute on function public.compute_record(bigint, bigint, date, jsonb, jsonb, jsonb) to service_role;
grant execute on function public.compute_run_start(date, text, text) to service_role;
grant execute on function public.compute_run_finish(bigint, text, jsonb, text) to service_role;
grant execute on function public.app_city_set_main_calc(text, bigint, text) to service_role;
grant execute on function public.app_compute_request(text, date) to service_role;
