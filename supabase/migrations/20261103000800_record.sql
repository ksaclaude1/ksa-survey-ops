-- 제출 상태(오늘 안 함·업로드 완료)와 Plan 4 결과 기록 입구(engine_record).
-- engine_record는 자동 컬럼(status_auto·done_m·length_m·start_auto/flag·end_auto/flag)만 쓴다 —
-- manual_done·manual_by·manual_at·start_manual·end_manual·assignee·note는 이 파일 어디에서도 쓰지 않는다
-- (globals.md "사람이 넣은 값은 자동 결과 기록이 절대 덮어쓰지 않는다"; 화면 값은 v_boundaries가 사람 값 우선으로 합친다).

-- 조사자가 "오늘 안 함". 그날 이미 완료면 conflict(완료를 없음으로 내리지 않는다). upsert의 where로 한 번에 판정해
-- 동시에 들어온 업로드 완료와 엇갈려도 완료가 이긴다.
create function public.app_skip_today(p_actor text, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_surveyor(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_today is null then
    raise exception 'bad_request';
  end if;

  insert into public.submissions (day, name, state, rst_files) values (p_today, p_actor, '없음', 0)
  on conflict (day, name) do update set state = '없음', rst_files = 0, at = now()
    where public.submissions.state <> '완료';
  if not found then
    raise exception 'conflict';
  end if;

  return jsonb_build_object('name', p_actor, 'state', '없음', 'rst_files', 0);
end;
$$;

-- complete 액션이 Drive 완료 뒤 부른다(사람 권한 검사 없음 — 이름은 토큰으로 확인된 것). 업로드는 없음이어도 완료로
-- 올리고, 건너뜀은 이미 완료면 그대로 둔다.
create function public.app_record_upload(p_name text, p_day date, p_skipped boolean, p_rst_files int)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_name is null or p_day is null or p_skipped is null or p_rst_files is null or p_rst_files < 0 then
    raise exception 'bad_request';
  end if;

  if p_skipped then
    insert into public.submissions (day, name, state, rst_files) values (p_day, p_name, '없음', 0)
    on conflict (day, name) do update set state = '없음', rst_files = 0, at = now()
      where public.submissions.state <> '완료';
  else
    insert into public.submissions (day, name, state, rst_files) values (p_day, p_name, '완료', p_rst_files)
    on conflict (day, name) do update set state = '완료', rst_files = excluded.rst_files, at = now();
  end if;

  return (select jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files)
            from public.submissions as s where s.day = p_day and s.name = p_name);
end;
$$;

-- Plan 4 Actions가 서비스 키로 직접 부른다(TS 검증을 거치지 않음) — 그래서 jsonb 모양을 여기서 전부 본다:
-- 틀리면 캐스트 오류(500)가 나기 전에 'bad_request'. raise는 트랜잭션 전체를 되돌리므로 앞 행도 남지 않는다.
-- 없는 bid는 unknown_bids, users에 없는 이름(daily_km.name 참조)은 unknown_names에 모으고 건너뛴다.
create function public.engine_record(p_city bigint, p_day date, p_first boolean, p_rows jsonb, p_daily jsonb)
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
  v_length double precision;
  v_km double precision;
  v_flag text;
  v_rows int := 0;
  v_daily int := 0;
  v_unknown_bids text[] := '{}';
  v_unknown_names text[] := '{}';
begin
  if p_day is null or p_first is null
     or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_typeof(p_daily) is distinct from 'array' then
    raise exception 'bad_request';
  end if;
  -- 도시 행을 잠가 같은 도시의 동시 기록을 한 줄로 세운다(last_processed_day·행별 갱신이 섞이지 않게).
  perform 1 from public.cities where id = p_city for update;
  if not found then
    raise exception 'not_found';
  end if;
  v_flag := case when p_first then '추정' else '자동' end;

  for v_el in select value from jsonb_array_elements(p_rows) loop
    -- 타입부터 확인하고(여기선 캐스트 없음) 그다음에 캐스트한다 — 캐스트 오류는 500이 된다.
    if jsonb_typeof(v_el) is distinct from 'object'
       or jsonb_typeof(v_el -> 'bid') is distinct from 'string'
       or jsonb_typeof(v_el -> 'status') is distinct from 'string'
       or jsonb_typeof(v_el -> 'done_m') is distinct from 'number'
       or jsonb_typeof(coalesce(v_el -> 'length_m', 'null')) not in ('number', 'null') then
      raise exception 'bad_request';
    end if;
    v_bid := v_el ->> 'bid';
    v_status := v_el ->> 'status';
    begin
      v_done := (v_el ->> 'done_m')::double precision;
      v_length := (v_el ->> 'length_m')::double precision;
    exception when numeric_value_out_of_range then -- 1e400 같은 jsonb 숫자는 double에 안 들어간다
      raise exception 'bad_request';
    end;
    if v_status not in ('진행예정', '진행중', '완료') or v_done < 0 or v_length < 0 then
      raise exception 'bad_request';
    end if;

    perform 1 from public.boundaries where city_id = p_city and bid = v_bid for update;
    if not found then
      v_unknown_bids := array_append(v_unknown_bids, v_bid);
      continue;
    end if;

    -- set 식의 컬럼은 모두 갱신 전 값이다(start_flag 조건이 보는 start_auto도 갱신 전).
    -- status_auto·done_m은 올라가기만 한다(R10): rst는 누적 기록이라 진짜 후퇴는 없고, 낮은 값 = rst 누락·일부라
    -- 진행을 지우면 안 된다(시트에서 옮긴 진행중도 status_auto에만 있으므로 이걸로 지켜진다).
    update public.boundaries set
        status_auto = case
          when array_position(array['진행예정', '진행중', '완료'], v_status)
               > array_position(array['진행예정', '진행중', '완료'], status_auto) then v_status
          else status_auto end,
        done_m = greatest(done_m, v_done),
        length_m = coalesce(v_length, length_m),
        start_auto = case when v_status <> '진행예정' and start_auto is null then p_day else start_auto end,
        start_flag = case when v_status <> '진행예정' and start_auto is null then v_flag else start_flag end,
        end_auto = case when v_status = '완료' and end_auto is null then p_day else end_auto end,
        end_flag = case when v_status = '완료' and end_auto is null then v_flag else end_flag end
      where city_id = p_city and bid = v_bid;
    v_rows := v_rows + 1;
  end loop;

  for v_el in select value from jsonb_array_elements(p_daily) loop
    if jsonb_typeof(v_el) is distinct from 'object'
       or jsonb_typeof(v_el -> 'name') is distinct from 'string'
       or jsonb_typeof(v_el -> 'km') is distinct from 'number' then
      raise exception 'bad_request';
    end if;
    begin
      v_km := (v_el ->> 'km')::double precision;
    exception when numeric_value_out_of_range then
      raise exception 'bad_request';
    end;
    if v_km < 0 then
      raise exception 'bad_request';
    end if;
    if not exists (select 1 from public.users where name = v_el ->> 'name') then
      v_unknown_names := array_append(v_unknown_names, v_el ->> 'name');
      continue;
    end if;

    insert into public.daily_km (city_id, day, name, km, source)
    values (p_city, p_day, v_el ->> 'name', v_km, '자동')
    on conflict (city_id, day, name) do update set km = excluded.km, source = excluded.source;
    v_daily := v_daily + 1;
  end loop;

  update public.cities set last_processed_day = greatest(last_processed_day, p_day) where id = p_city;

  return jsonb_build_object(
    'rows', v_rows, 'daily', v_daily,
    'unknown_bids', to_jsonb(v_unknown_bids), 'unknown_names', to_jsonb(v_unknown_names));
end;
$$;

revoke all on function public.app_skip_today(text, date) from public, anon, authenticated;
revoke all on function public.app_record_upload(text, date, boolean, int) from public, anon, authenticated;
revoke all on function public.engine_record(bigint, date, boolean, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.app_skip_today(text, date) to service_role;
grant execute on function public.app_record_upload(text, date, boolean, int) to service_role;
grant execute on function public.engine_record(bigint, date, boolean, jsonb, jsonb) to service_role;
