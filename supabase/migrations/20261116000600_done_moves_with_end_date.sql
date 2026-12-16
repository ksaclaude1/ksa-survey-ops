-- 102차(사용자 2026-11-16 「실적 잡힌 뒤에 완료일을 바꾸면 완료일 실적으로 들어가게 해줘야지」, Codex 102 high 1):
-- 사람 완료일(manual_done_day)이 바뀌면 이미 센 남은 링크('done') 실적을 새 완료일로 옮긴다.
--   compute_targets: 새 완료일(p_day) 계산엔 옛 날 'done' 링크를 counted에서 빼고(엔진이 p_day 몫으로 다시 셈),
--                    옛 날 계산엔 frozen_counted에서 뺀다(그 날 실적에서 빠짐).
--   compute_record: 옛 줄을 지운다(옛 날·새 날 어느 쪽을 계산해도).
--   compute_late_manual_days: 옛 날도 다시 계산할 날로 준다(새 완료일이 뒤면 새 날만으로는 옛 날 실적이 안 빠짐).

-- 20261108000600_kpi_split.sql compute_record 본문 + 옮긴 'done' 줄 지우기.
create or replace function public.compute_record(p_run bigint, p_city bigint, p_day date, p_rows jsonb, p_daily jsonb, p_counted jsonb,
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
  -- 102차: 완료일이 바뀐 바운더리의 'done' 링크(남은 링크 실적)는 새 완료일로 옮긴다 — 옛 날을 계산하면 그 날에서 빼고(동결이어도),
  -- 새 완료일을 계산하면 옛 날 줄을 지운 뒤 엔진이 다시 센 것을 넣는다(compute_targets가 counted에서 뺀다). 옛 날 일일 실적은
  -- 따라잡기(compute_late_manual_days)가 옛 날도 다시 계산해서 맞춘다.
  delete from public.counted_links as k using public.boundaries as b
   where k.city_id = p_city and b.city_id = k.city_id and b.bid = k.bid and k.reason = 'done'
     and public.manual_done_day(b) is not null and public.manual_done_day(b) <> k.first_day
     and (k.first_day = p_day or public.manual_done_day(b) = p_day);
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

-- 20261110000600_main_link_groups.sql compute_targets 본문 + 완료일이 바뀐 'done' 링크.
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
                'field_done', b.field_done, 'field_off', b.field_done_manual_off, 'link_idx', b.link_idx,
                'link_stale', b.link_idx is not null and b.link_rev is distinct from c.link_rev,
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
         from public.counted_links as k
        where k.first_day <> p_day
          -- 102차: 완료일이 p_day로 바뀐 바운더리의 옛 날 'done' 링크는 빼서 p_day 몫으로 다시 센다(compute_record가 옛 줄을 지움).
          and not (k.reason = 'done' and exists (select 1 from public.boundaries as b
                     where b.city_id = k.city_id and b.bid = k.bid and public.manual_done_day(b) = p_day))),
      '[]'::jsonb),
    'frozen_counted', coalesce(
      (select jsonb_agg(jsonb_build_object('city_id', k.city_id, 'kind', k.kind, 'link_idx', k.link_idx, 'bid', k.bid,
                                           'name', k.name) order by k.city_id, k.kind, k.link_idx)
         from public.counted_links as k join public.boundaries as b on b.city_id = k.city_id and b.bid = k.bid
        where k.first_day = p_day and public.eff_status(b) = '완료'
          and not (b.status_auto = '완료' and b.done_auto_day = p_day) and public.manual_done_day(b) is distinct from p_day
          -- 102차: 완료일이 다른 날로 바뀐 'done' 링크는 이 날에 남기지 않는다(새 완료일로 옮김).
          and not (k.reason = 'done' and public.manual_done_day(b) is not null)),
      '[]'::jsonb));
end;
$$;

-- 20261105001100_late_manual.sql compute_late_manual_days + 옛 날.
create or replace function public.compute_late_manual_days(p_after date, p_until date)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('day', x.day, 'city_id', x.city_id, 'bid', x.bid)
                            order by x.day, x.city_id, x.bid collate "C"), '[]'::jsonb)
    from (select public.manual_done_day(b) as day, b.city_id, b.bid
            from public.boundaries as b
           where public.manual_done_day(b) >= p_after and public.manual_done_day(b) < p_until
             and b.manual_rk4_day is distinct from public.manual_done_day(b)
          union
          -- 102차: 완료일이 바뀌어 옛 날에 남은 'done' 링크 — 옛 날도 다시 계산해야 그 날 실적에서 빠진다.
          -- ponytail: rst 보관 7일(ci RST_KEEP_DAYS) 안만 — 더 옛 날은 다시 계산하면 rst가 없어 그 날 실적이 지워진다.
          select distinct k.first_day, k.city_id, k.bid
            from public.counted_links as k join public.boundaries as b on b.city_id = k.city_id and b.bid = k.bid
           where k.reason = 'done' and public.manual_done_day(b) is not null and public.manual_done_day(b) <> k.first_day
             and k.first_day >= greatest(p_after, p_until - 7) and k.first_day < p_until) as x;
$$;
