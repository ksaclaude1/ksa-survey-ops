-- Plan 4 T2b (사용자 요청 2026-11-05): 날짜로 정해지는 상태 + 수동 상태 선택(진행예정·진행중·완료).
-- 보이는 상태 = 수동 선택이 "마지막 행동"이면 수동 값, 아니면 greatest(날짜 상태, status_auto)(진행예정<진행중<완료).
-- 날짜 상태 = 보이는 완료일 있음 → 완료, 보이는 시작일 <= 리야드 오늘 → 진행중, 아니면 진행예정.
-- 수동 선택으로 진행중·진행예정으로 내리면 완료 연장 = 그 바운더리 RK4 센 링크 합(done_rk4_m)만.
alter table public.boundaries
  add column if not exists status_manual text check (status_manual in ('진행예정', '진행중', '완료')),
  add column if not exists status_manual_at timestamptz,
  add column if not exists status_auto_at timestamptz,
  add column if not exists done_rk4_m double precision not null default 0,
  add column if not exists done_auto_day date; -- 계산이 status_auto를 완료로 올린 계산 날짜(같은 날 재계산 판별용)

-- 기존 사람 완료 처리 = 완료 선택(행동 시각 = 완료 처리 시각).
update public.boundaries set status_manual = '완료', status_manual_at = coalesce(manual_at, now())
 where manual_done and status_manual is null;

-- 규칙은 여기 한 곳(Task 1 helper처럼) — 뷰·app_set_status·트리거가 같이 쓴다.
-- 수동 선택이 이김 = status_manual_at >= 날짜 수정·자동 변경 중 가장 늦은 시각(같은 행동이 날짜도 찍으면 같은 시각 → 수동).
create function public.status_manual_wins(b public.boundaries) returns boolean
language sql immutable
as $$ select b.status_manual is not null and coalesce(b.status_manual_at >= coalesce(
         greatest(b.start_manual_at, b.end_manual_at, b.status_auto_at, b.start_auto_at, b.end_auto_at), '-infinity'), false) $$;

-- 리야드 오늘을 보므로 stable.
create function public.date_status(b public.boundaries) returns text
language sql stable
as $$ select case when public.eff_end(b) is not null then '완료'
                  when public.eff_start(b) <= (now() at time zone 'Asia/Riyadh')::date then '진행중'
                  else '진행예정' end $$;

create function public.eff_status(b public.boundaries) returns text
language sql stable
as $$ select case when public.status_manual_wins(b) then b.status_manual
                  else (array['진행예정', '진행중', '완료'])[greatest(
                         array_position(array['진행예정', '진행중', '완료'], public.date_status(b)),
                         array_position(array['진행예정', '진행중', '완료'], b.status_auto))] end $$;

-- 사람이 완료로 만든 날(리야드): 이기는 수동 행동이 완료 선택이거나, 보이는 완료일이 사람이 넣은 완료일일 때 그 행동의 날.
-- 완료가 아니거나 완료가 자동에서 왔으면 null. compute_record(그날 예외)와 compute_targets(manual_day)가 같이 쓴다(리뷰 I2).
create function public.manual_done_day(b public.boundaries) returns date
language sql stable
as $$ select case when public.eff_status(b) <> '완료' then null
                  when public.status_manual_wins(b) and b.status_manual = '완료' then (b.status_manual_at at time zone 'Asia/Riyadh')::date
                  when b.end_manual is not null and public.end_manual_wins(b) then (b.end_manual_at at time zone 'Asia/Riyadh')::date
             end $$;

create function public.done_m_shown(b public.boundaries) returns double precision
language sql immutable
as $$ select case when public.status_manual_wins(b) and b.status_manual <> '완료' then b.done_rk4_m else b.done_m end $$;

revoke all on function public.status_manual_wins(public.boundaries), public.date_status(public.boundaries),
  public.eff_status(public.boundaries), public.manual_done_day(public.boundaries), public.done_m_shown(public.boundaries)
  from public, anon, authenticated;

-- manual_done(호환) = "완료를 골랐고 그 선택이 이김". 행 열만으로 정해지므로 트리거가 모든 쓰기에서 맞춘다
-- (compute_targets의 manual_done·manual_day, 시트 가져오기 등 예전 경로가 그대로 동작).
-- 예전 경로가 manual_done만 켜거나 끄면(시트 가져오기·직접 insert) 그것을 완료 선택/선택 없음으로 받는다.
create function public.boundaries_sync_manual_done()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    if new.manual_done and new.status_manual is null then
      new.status_manual := '완료';
      new.status_manual_at := coalesce(new.manual_at, now());
    end if;
  elsif new.status_manual is not distinct from old.status_manual
        and new.status_manual_at is not distinct from old.status_manual_at
        and new.manual_done is distinct from old.manual_done then
    new.status_manual := case when new.manual_done then '완료' end;
    new.status_manual_at := case when new.manual_done and new.manual_at is distinct from old.manual_at
                                 then coalesce(new.manual_at, now()) else now() end; -- 쓴 쪽이 준 행동 시각

  end if;
  new.manual_done := new.status_manual is not distinct from '완료' and public.status_manual_wins(new);
  return new;
end;
$$;

create trigger boundaries_sync_manual_done
  before insert or update on public.boundaries
  for each row execute function public.boundaries_sync_manual_done();

-- 백필 뒤 저장된 manual_done을 규칙대로 다시 맞춘다(수동 선택이 지는 행이 있으면 false로, 리뷰 M1).
update public.boundaries set manual_done = manual_done where manual_done;

-- 20261105000100 뷰 + status = eff_status, done_m_shown, status_by_hand. b.*에 새 열이 끼므로 지우고 다시 만든다.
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
  public.status_manual_wins(b) as status_by_hand -- 보이는 상태가 사람이 고른 것(화면 '· 수동')
from public.boundaries as b;

revoke all on public.v_boundaries from public, anon, authenticated;

-- 상태 고르기. p_status null = 선택 없음(날짜·자동 규칙으로 — app_set_manual_done(false) 호환용, 화면에는 없음).
-- 완료 = 예전 완료 처리(빈 시작일·완료일을 오늘로 채움). 진행중 = 완료 처리가 채운 완료일을 지움.
-- 진행예정·없음 = 채운 시작일·완료일 둘 다 지움. 지운 것도 날짜 행동(*_manual_at = now()) — 같은 시각이라 수동 선택이 이긴다.
create function public.app_set_status(p_actor text, p_city bigint, p_bid text, p_status text, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
  v_fill_start boolean;
  v_fill_end boolean;
  v_clear_start boolean;
  v_clear_end boolean;
begin
  if p_status is not null and p_status not in ('진행예정', '진행중', '완료') then
    raise exception 'bad_request';
  end if;
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  -- 미배정(assignee null)이면 예전 식은 null이 돼 막지 못했다 — is not distinct from으로 거짓이 되게.
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee is not distinct from p_actor) then
    raise exception 'forbidden';
  end if;

  if p_status = '완료' then
    if v_row.manual_done then
      return public.app_boundary_row(p_city, p_bid); -- 이미 완료 선택 — 채움 표시를 덮어쓰지 않는다
    end if;
    if public.eff_end(v_row) is null and public.eff_start(v_row) > p_today then
      raise exception 'bad_request';
    end if;
    v_fill_end := public.eff_end(v_row) is null;
    v_fill_start := public.eff_start(v_row) is null
                    and coalesce(public.eff_end(v_row), p_today) >= p_today; -- 완료일보다 뒤인 시작일은 안 만든다
    update public.boundaries
       set status_manual = '완료',
           status_manual_at = now(),
           manual_by = p_actor,
           manual_at = now(),
           end_manual = case when v_fill_end then p_today else end_manual end,
           start_manual = case when v_fill_start then p_today else start_manual end,
           done_filled_end = done_filled_end or v_fill_end,
           done_filled_start = done_filled_start or v_fill_start,
           end_manual_at = case when v_fill_end then now() else end_manual_at end,
           start_manual_at = case when v_fill_start then now() else start_manual_at end
     where city_id = p_city and bid = p_bid;
  else
    v_clear_end := v_row.done_filled_end;
    v_clear_start := v_row.done_filled_start and p_status is distinct from '진행중';
    update public.boundaries
       set status_manual = p_status,
           status_manual_at = now(),
           end_manual = case when v_clear_end then null else end_manual end,
           start_manual = case when v_clear_start then null else start_manual end,
           end_manual_at = case when v_clear_end then now() else end_manual_at end,
           start_manual_at = case when v_clear_start then now() else start_manual_at end,
           done_filled_end = done_filled_end and not v_clear_end,
           done_filled_start = done_filled_start and not v_clear_start
     where city_id = p_city and bid = p_bid;
  end if;

  return public.app_boundary_row(p_city, p_bid);
end;
$$;

revoke all on function public.app_set_status(text, bigint, text, text, date) from public, anon, authenticated;
grant execute on function public.app_set_status(text, bigint, text, text, date) to service_role;

-- 호환: 완료 처리 = 완료 선택, 되돌리기 = 선택 없음(예전처럼 자동·날짜 규칙으로 돌아감 + 채운 날짜 지움).
create or replace function public.app_set_manual_done(p_actor text, p_city bigint, p_bid text, p_done boolean, p_today date)
returns jsonb
language sql
security definer
set search_path = public
as $$ select public.app_set_status(p_actor, p_city, p_bid, case when p_done then '완료' end, p_today) $$;

-- 20261104000300 본문 + done_m = 보이는 완료 연장.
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
        'note', b.note)
      from public.v_boundaries as b
     where b.city_id = p_city and b.bid = p_bid
  );
end;
$$;

-- 20261105000200 compute_record + p_rows[].done_rk4_m(필수, 0 <= done_rk4_m <= done_m + 1e-6, 넘친 만큼은 done_m으로 깎음) 저장,
-- done_m_at은 done_m·done_rk4_m 중 하나라도 바뀔 때만, status_auto가 실제로 올라가면 status_auto_at = now()·done_auto_day.
-- 완료 동결(사용자 2026-11-05 "자동이든 수동이든 완료처리 된 바운더리는 rst가 들어와도 덮어쓰지 않게"):
--   이 호출 전에 보이는 상태가 완료인 바운더리는 status_auto·시작/완료 자동값·done_m·done_rk4_m·센 링크를 안 바꾸고,
--   들어온 값이 다르면 경고만. 예외(같은 날 재계산 멱등): 계산이 바로 이 p_day에 완료로 올린 것은 그대로 다시 쓴다.
--   사람이 이 p_day(리야드)에 완료로 만든 것(manual_done_day — 완료 선택 또는 사람이 넣은 완료일)은 상태·날짜만 동결하고
--   done_m·센 링크는 쓴다(그날 RK4 'done' 세기).
--   사람이 진행중·진행예정으로 내리면 보이는 상태가 완료가 아니므로 다시 계산이 적용된다.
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

  return jsonb_build_object(
    'rows', v_rows, 'daily', v_daily, 'counted', v_counted,
    'unknown_bids', to_jsonb(v_unknown_bids), 'unknown_names', to_jsonb(v_unknown_names), 'warnings', to_jsonb(v_warnings));
end;
$$;

-- 20261105000200 app_dashboard 본문 + 바운더리 done_m = 보이는 완료 연장(done_m_shown).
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
          'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m_shown, 'manual_done', b.manual_done,
        'status_by_hand', b.status_by_hand,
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

-- 리뷰 I1: 20261105000100 app_set_dates 본문 + 권한 검사 한 줄 — 미배정(assignee null)이면 관리자만.
create or replace function public.app_set_dates(p_actor text, p_city bigint, p_bid text, p_which text, p_date date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
  v_new_start date;
  v_new_end date;
  v_new public.boundaries;
begin
  if p_which not in ('start', 'end') then
    raise exception 'bad_request';
  end if;

  -- for update로 행을 잠근다: 이 아래에서 건드리지 않는 쪽 컬럼(start_manual/end_manual)을 이 스냅샷 값으로
  -- 그대로 써 넣으므로, 잠그지 않으면 동시에 다른 쪽 날짜를 바꾸는 호출의 결과를 덮어써 잃어버릴 수 있다.
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee is not distinct from p_actor) then
    raise exception 'forbidden';
  end if;

  v_new_start := case when p_which = 'start' then p_date else v_row.start_manual end;
  v_new_end := case when p_which = 'end' then p_date else v_row.end_manual end;
  if p_which = 'end' and p_date is not null and v_row.done_filled_start and v_row.start_manual > p_date then
    v_new_start := p_date;
  end if;
  -- 바꾼 뒤의 행으로 보이는 시작일·완료일을 검사한다(뷰와 같은 규칙).
  v_new := v_row;
  v_new.start_manual := v_new_start;
  v_new.end_manual := v_new_end;
  if p_which = 'start' or v_new_start is distinct from v_row.start_manual then
    v_new.start_manual_at := now();
  end if;
  if p_which = 'end' then
    v_new.end_manual_at := now();
  end if;
  if public.eff_start(v_new) > public.eff_end(v_new) then
    raise exception 'bad_request';
  end if;

  update public.boundaries
     set start_manual = v_new.start_manual,
         end_manual = v_new.end_manual,
         start_manual_at = v_new.start_manual_at,
         end_manual_at = v_new.end_manual_at
   where city_id = p_city and bid = p_bid;

  return public.app_boundary_row(p_city, p_bid);
end;
$$;

-- 리뷰 I4: 20261104000300 app_assign_apply 본문 + 상태 검사 한 줄 — 보이는 상태(eff_status)가 진행예정인 것만.
create or replace function public.app_assign_apply(p_actor text, p_city bigint, p_items jsonb, p_params jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item record;
  v_row public.boundaries;
  v_status text;
  v_kind text;
  v_prev jsonb := '{}'::jsonb;
  v_run_id bigint;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_typeof(p_params) is distinct from 'object' then
    raise exception 'bad_request';
  end if;

  for v_item in select * from jsonb_to_recordset(p_items) as x(bid text, name text) order by x.bid loop
    select * into v_row from public.boundaries where city_id = p_city and bid = v_item.bid for update;
    if not found then
      raise exception 'stale';
    end if;
    if v_kind is null then
      v_kind := v_row.kind;
    elsif v_kind <> v_row.kind then
      raise exception 'bad_request';
    end if;
    v_status := public.eff_status(v_row); -- 화면이 고르는 것(보이는 상태)과 같은 규칙
    if v_status <> '진행예정' or not public.is_surveyor(v_item.name) then
      raise exception 'stale';
    end if;
    v_prev := v_prev || jsonb_build_object(v_item.bid, jsonb_build_object('assignee', v_row.assignee, 'week', v_row.week));
  end loop;

  update public.boundaries as b set assignee = x.name, week = x.week
    from jsonb_to_recordset(p_items) as x(bid text, name text, week int)
   where b.city_id = p_city and b.bid = x.bid;

  insert into public.assign_runs (city_id, actor, params, prev, items)
  values (p_city, p_actor, p_params, v_prev, p_items)
  returning id into v_run_id;

  return jsonb_build_object('run_id', v_run_id);
end;
$$;

-- 리뷰 I2: 20261105000200 compute_targets 본문 + manual_done/manual_day = 사람이 완료로 만든 날(manual_done_day).
-- 완료일을 사람이 넣어 완료된 것도 그날 RK4 'done' 세기를 받는다.
-- assignee = 담당 조사자 — 엔진이 'done' 링크를 그날 자료를 올린 담당자 몫으로 센다(Plan 4 T5 리뷰).
-- done_m·done_rk4_m = 저장된 완료 연장(rst 없이 사람이 오늘 완료한 골목의 RK4 아닌 몫을 그대로 두려고, 최종 리뷰 M7).
-- counted[].reason = 센 이유 — 엔진이 칸 상태 판정에서 'gps'로 센 링크를 뺀다(spec §6-1 rst만).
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
                'done_m', b.done_m, 'done_rk4_m', b.done_rk4_m) order by b.bid collate "C")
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
      '[]'::jsonb));
end;
$$;
