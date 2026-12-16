-- 49차 D(사용자 2026-11-08 "총연장이랑 조사완료 연장에 메인도로, RK4, 골목길 연장이 따로 나왔으면"):
--   boundaries.rk4_total_m = 골목 바운더리에 배정된 RK4 링크 길이 합(47차 배정 규칙, 러너가 매 실행 모든 바운더리에 — 메인 0).
--   null = 아직 계산 안 됨(화면은 RK4 '계산 전'). compute_record가 새 인자 p_rk4로 받는다(기본 null — 옛 러너도 그대로 됨).
--   대시보드(app_dashboard·app_dashboard_light)·[전체](app_overview)·고친 행(app_boundary_row — 화면이 저장 뒤 그 행으로 바꾼다)
--   바운더리에 done_rk4_m·rk4_total_m을, 대시보드·[전체] 줄에 rk4_ready(+ [전체] has_city_total)를 더한다(행 모양이 대시보드와 같아야 60초 새로고침이 '같은 값'으로 본다).
-- 본문은 모두 가장 최근 정의 그대로 + 위 변경만:
--   compute_record = 20261108000400_alley_rule.sql, app_dashboard·app_dashboard_light = 20261108000100_holidays.sql,
--   app_overview = 20261105001500_overview.sql(20261106000100은 감싸기만), v_boundaries·app_boundary_row = 20261107000200_rk4_field.sql.

alter table public.boundaries add column if not exists rk4_total_m double precision;

-- v_boundaries는 b.*가 만들 때 굳는다 — 새 열이 중간에 끼므로 지우고 다시 만든다(20261107000200과 같은 정의).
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

-- 인자가 하나 늘어 create or replace로는 새 함수가 따로 생긴다 — 옛 것을 지우고 만든다(이름 인자 호출은 그대로 맞음).
drop function public.compute_record(bigint, bigint, date, jsonb, jsonb, jsonb);
create function public.compute_record(p_run bigint, p_city bigint, p_day date, p_rows jsonb, p_daily jsonb, p_counted jsonb,
                                      p_rk4 jsonb default null)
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
     or jsonb_typeof(p_counted) is distinct from 'array'
     or jsonb_typeof(coalesce(p_rk4, '{}')) is distinct from 'object' then
    raise exception 'bad_request';
  end if;
  -- 49차: p_rk4 = {bid: 배정 RK4 링크 길이 합(m)} — 값은 0 이상 숫자. null(옛 러너) = 손대지 않음.
  if exists (select 1 from jsonb_each(coalesce(p_rk4, '{}')) as e where jsonb_typeof(e.value) is distinct from 'number') then
    raise exception 'bad_request';
  end if;
  begin
    if exists (select 1 from jsonb_each(coalesce(p_rk4, '{}')) as e where (e.value)::double precision < 0) then
      raise exception 'bad_request';
    end if;
  exception when numeric_value_out_of_range then
    raise exception 'bad_request';
  end;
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
    if v_kind not in ('alley', 'main') or (v_el ->> 'reason') not in ('rst', 'gps', 'done', 'migrate') then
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

  -- 49차: 바운더리 RK4 총 연장 — 상태·동결과 무관한 도로망 값이라 모든 바운더리에(바뀐 것만 — done_m_at·api_at은 안 건드림).
  update public.boundaries as b set rk4_total_m = (e.value)::double precision
    from jsonb_each(coalesce(p_rk4, '{}')) as e
   where b.city_id = p_city and b.bid = e.key and b.rk4_total_m is distinct from (e.value)::double precision;

  update public.cities set last_processed_day = greatest(last_processed_day, p_day) where id = p_city;
  -- 한 트랜잭션 — 도시 기록이 실패하면 이 표시도 안 남아 다음 계산이 그 날을 다시 한다.
  update public.boundaries set manual_rk4_day = p_day
   where city_id = p_city and bid = any (v_manual_today) and manual_rk4_day is distinct from p_day;

  return jsonb_build_object(
    'rows', v_rows, 'daily', v_daily, 'counted', v_counted,
    'unknown_bids', to_jsonb(v_unknown_bids), 'unknown_names', to_jsonb(v_unknown_names), 'warnings', to_jsonb(v_warnings));
end;
$$;

revoke all on function public.compute_record(bigint, bigint, date, jsonb, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.compute_record(bigint, bigint, date, jsonb, jsonb, jsonb, jsonb) to service_role;

-- 20261108000100_holidays.sql app_dashboard 본문 + 바운더리 done_rk4_m·rk4_total_m.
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
          'video_done', b.video_done, 'video_done_at', b.video_done_at, 'video_done_by', b.video_done_by,
          'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m) order by b.bid collate "C")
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
    -- 49차 리뷰 I2: 러너가 계산하는 도시(시트 전용 아님 + 도로망 있음)만 RK4 총 연장이 생긴다 — 아니면 화면이 '—'(계산 전 아님)
    || jsonb_build_object('rk4_ready', not v_city.sheet_only and v_city.network_md5 is not null)
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261108000100_holidays.sql app_dashboard_light 본문 + 바운더리 done_rk4_m·rk4_total_m.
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
          'video_done', b.video_done, 'video_done_at', b.video_done_at, 'video_done_by', b.video_done_by,
          'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m) order by b.bid collate "C")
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
    -- 49차 리뷰 I2: 러너가 계산하는 도시(시트 전용 아님 + 도로망 있음)만 RK4 총 연장이 생긴다 — 아니면 화면이 '—'(계산 전 아님)
    || jsonb_build_object('rk4_ready', not v_city.sheet_only and v_city.network_md5 is not null)
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261105001500_overview.sql app_overview 본문 + 바운더리 done_rk4_m·rk4_total_m([전체] 탭 3구분).
create or replace function public.app_overview(p_actor text, p_polygons boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_last_run jsonb;
begin
  v_me := public.app_me(p_actor); -- 활성 사용자가 아니면 not_found

  v_last_run := (select jsonb_build_object('id', r.id, 'day', r.day, 'status', r.status, 'reason', r.reason,
                                           'finished_at', r.finished_at, 'requested_at', r.requested_at)
                   from public.compute_runs as r order by r.id desc limit 1);

  return jsonb_build_object(
    'me', v_me,
    'cities', coalesce(
      (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c), '[]'::jsonb),
    'deadline', coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb),
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor and not u.hidden),
      '[]'::jsonb),
    'last_run', v_last_run,
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', c.id, 'name', c.name, 'sheet_only', c.sheet_only, 'total_src', c.total_src,
          'rk4_ready', not c.sheet_only and c.network_md5 is not null, 'has_city_total', c.total_m is not null, -- 49차 리뷰 I1·I2
          'total_m', coalesce(c.total_m, s.alley_m)
                     + case when c.total_src = '시트' then 0 else s.main_m end,
          'done_m', s.done_m,
          'counts', jsonb_build_object('진행예정', s.planned, '진행중', s.doing, '완료', s.done),
          'period_from', c.period_from, 'period_to', c.period_to,
          'last_processed_day', c.last_processed_day,
          'boundaries', s.rows) order by c.name collate "C", c.id)
        from public.cities as c
        cross join lateral (
          select coalesce(sum(b.length_m) filter (where b.kind is distinct from 'main'), 0) as alley_m,
                 coalesce(sum(b.length_m) filter (where b.kind = 'main'), 0) as main_m,
                 coalesce(sum(case when b.status = '완료' then b.length_m
                                   else least(coalesce(b.done_m_shown, 0), b.length_m) end), 0) as done_m,
                 count(*) filter (where b.status = '진행예정') as planned,
                 count(*) filter (where b.status = '진행중') as doing,
                 count(*) filter (where b.status = '완료') as done,
                 coalesce(jsonb_agg(jsonb_build_object(
                     'bid', b.bid, 'kind', b.kind, 'status', b.status, 'length_m', b.length_m, 'done_m', b.done_m_shown,
                     'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m)
                   || case when not p_polygons then '{}'::jsonb else jsonb_build_object(
                     -- 좌표 소수 6자리(≈0.1 m)로 — 모든 도시를 한 번에 실어 원래 자릿수(15~17)면 리야드급 3개 도시가 수 MB.
                     'polygon', coalesce((
                       select jsonb_agg((
                           select jsonb_agg(jsonb_build_array(round((pt.v ->> 0)::numeric, 6), round((pt.v ->> 1)::numeric, 6)) order by pt.n)
                             from jsonb_array_elements(ring.v) with ordinality as pt(v, n)) order by ring.n)
                         from jsonb_array_elements(b.polygon) with ordinality as ring(v, n)), '[]'::jsonb)) end
                   order by b.bid collate "C"), '[]'::jsonb) as rows
            from public.v_boundaries as b where b.city_id = c.id) as s),
      '[]'::jsonb))
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261107000200_rk4_field.sql app_boundary_row 본문 + done_rk4_m·rk4_total_m.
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
          'video_done', b.video_done, 'video_done_at', b.video_done_at, 'video_done_by', b.video_done_by,
          'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m)
      from public.v_boundaries as b
     where b.city_id = p_city and b.bid = p_bid
  );
end;
$$;
