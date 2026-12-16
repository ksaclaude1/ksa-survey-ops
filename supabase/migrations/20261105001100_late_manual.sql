-- 6차 C (사용자 결정 2026-11-05 "다음 계산 때 넣게 해줘"): 17:00 계산 뒤 사람이 그날(D) 완료 처리하면, D 계산은 이미 끝났고
-- 다음 날부터는 완료 동결이라 D에 셀 RK4·메인 'done' 링크가 영영 안 센다. 러너가 다음 계산 앞에서 그런 D를 먼저 다시 계산한다
-- (compute_record same_manual — 사람이 완료한 바로 그날의 재계산은 done_m·센 링크를 쓴다).
-- "처리됐나"는 기록으로: manual_rk4_day = 사람 완료일(manual_done_day)의 계산 기록이 성공한 날. 다르면(또는 비면) 아직 안 셈.
-- 도시 기록이 실패하면 표시가 안 남아 다음 계산이 다시 한다. 사람이 완료를 내리거나 다른 날 다시 완료하면 manual_done_day가 바뀌어
-- 저절로 다시 늦은 날이 된다(배정 링크가 이미 셌는지는 SQL로 모른다 — 다시 계산은 멱등이라 넘치게 잡아도 된다).
alter table public.boundaries add column if not exists manual_rk4_day date;

-- manual_done_day와 같은 갈래의 행동 시각: 이긴 완료 선택의 시각, 아니면 사람이 넣은 완료일의 시각.
create function public.manual_done_at(b public.boundaries) returns timestamptz
language sql stable
as $$ select case when public.manual_done_day(b) is null then null
                  when public.status_manual_wins(b) and b.status_manual = '완료' then b.status_manual_at
                  else b.end_manual_at end $$;

revoke all on function public.manual_done_at(public.boundaries) from public, anon, authenticated;

-- 배포 전 사람 완료(리뷰 C1): 그날 끝난 실행(ok·failed)이 행동 뒤에 요청됐으면 이미 셈 → 처리됨. 그날 끝난 실행이 하나도 없는
-- 지난 날(계산 파이프라인 전 — 운영 데이터 거의 전부)도 처리됨 — 사용자 규칙은 "계산이 돈 뒤의 완료"뿐이고, 처음으로 그날을 계산하면
-- 그 바운더리의 'done' 링크가 전부 그날 몫으로 몰리고 시트 일일거리도 덮는다. 오늘(리야드) 완료는 오늘 계산 몫이라 두고.
-- backfill:begin
update public.boundaries as b set manual_rk4_day = public.manual_done_day(b)
 where public.manual_done_day(b) is not null
   and public.manual_done_at(b) <= coalesce(
         (select max(r.requested_at) from public.compute_runs as r
           where r.day = public.manual_done_day(b) and r.status in ('ok', 'failed')),
         case when public.manual_done_day(b) < (now() at time zone 'Asia/Riyadh')::date then 'infinity'::timestamptz end);
-- backfill:end

-- 리뷰 M1: 늦은 완료 따라잡기는 늦은 업로드('late', Edge compute_auto_start)와 구분해 'late_manual'.
alter table public.compute_runs drop constraint if exists compute_runs_reason_check;
alter table public.compute_runs add constraint compute_runs_reason_check
  check (reason in ('all_done', 'deadline', 'manual', 'late', 'late_manual'));

-- 20261105000200 compute_run_start + 'late_manual'.
create or replace function public.compute_run_start(p_day date, p_reason text, p_by text)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id bigint;
begin
  if p_day is null or p_reason is null or p_reason not in ('all_done', 'deadline', 'manual', 'late', 'late_manual') then
    raise exception 'bad_request';
  end if;
  insert into public.compute_runs (day, reason, status, requested_by) values (p_day, p_reason, 'queued', p_by)
  returning id into v_id;
  return v_id;
end;
$$;

-- 20261105000250 compute_record 본문 + 끝에 manual_rk4_day 표시(v_manual_today).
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
  -- 한 트랜잭션 — 도시 기록이 실패하면 이 표시도 안 남아 다음 계산이 그 날을 다시 한다.
  update public.boundaries set manual_rk4_day = p_day
   where city_id = p_city and bid = any (v_manual_today) and manual_rk4_day is distinct from p_day;

  return jsonb_build_object(
    'rows', v_rows, 'daily', v_daily, 'counted', v_counted,
    'unknown_bids', to_jsonb(v_unknown_bids), 'unknown_names', to_jsonb(v_unknown_names), 'warnings', to_jsonb(v_warnings));
end;
$$;

-- p_after <= day < p_until 인 사람 완료일 중 아직 처리 안 된 것 [{day, city_id, bid}], day·city·bid 순.
-- bid도 같이 — 러너가 rst 보관 기간 밖인 D는 바운더리별 경고만 낸다.
create function public.compute_late_manual_days(p_after date, p_until date)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('day', x.day, 'city_id', x.city_id, 'bid', x.bid)
                            order by x.day, x.city_id, x.bid collate "C"), '[]'::jsonb)
    from (select public.manual_done_day(b) as day, b.city_id, b.bid, b.manual_rk4_day
            from public.boundaries as b) as x
   where x.day >= p_after and x.day < p_until and x.manual_rk4_day is distinct from x.day;
$$;

revoke all on function public.compute_late_manual_days(date, date) from public, anon, authenticated;
grant execute on function public.compute_late_manual_days(date, date) to service_role;

-- 리뷰 M4: rst 보관 기간이 지나 다시 계산할 수 없는 늦은 완료 — 러너가 한 번 경고하고 처리됨으로 표시(경고가 되풀이되지 않게).
-- 그 사이 사람이 완료를 바꿨으면(manual_done_day가 p_day가 아님) 안 건드린다. 반환 = 표시한 행 수.
create function public.compute_late_manual_skip(p_city bigint, p_bid text, p_day date)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
begin
  if p_city is null or p_bid is null or p_day is null then
    raise exception 'bad_request';
  end if;
  update public.boundaries as b set manual_rk4_day = p_day
   where b.city_id = p_city and b.bid = p_bid and public.manual_done_day(b) = p_day
     and b.manual_rk4_day is distinct from p_day;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function public.compute_late_manual_skip(bigint, text, date) from public, anon, authenticated;
grant execute on function public.compute_late_manual_skip(bigint, text, date) to service_role;

-- 리뷰(기존 문제): compute_record가 동결하는 바운더리(호출 전 보이는 상태 완료, 같은 날 예외 아님 — v_frozen과 같은 식)를 엔진이
-- 알아야 그 바운더리 링크를 그날 센 링크·조사 연장에 다시 넣지 않는다 → boundaries[].frozen.
-- frozen_counted = 그 바운더리의 그날(p_day) 센 링크(compute_record가 지우지 않고 남기는 것) — 지난 날 다시 계산할 때 그날 조사 연장에
-- 계속 들어가게(daily_done은 그날 것을 지우고 다시 쓴다).
-- 20261105000250 compute_targets 본문 + 위 두 가지.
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
                'done_m', b.done_m, 'done_rk4_m', b.done_rk4_m,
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
