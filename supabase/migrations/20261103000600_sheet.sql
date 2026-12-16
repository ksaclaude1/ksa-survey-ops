-- 기존 시트 기록을 한 번에 가져오기(이관). 관리자만, 한 트랜잭션. 시트에서 옮긴 값은 모두 수동이다
-- (설계서 §6, globals.md "사람이 넣은 값은 자동 결과가 절대 덮어쓰지 않는다") — start/end는 start_manual/
-- end_manual에만 쓰고, 완료는 manual_done/manual_by에, 진행중은 status_auto에만 반영한다.
-- 행마다 for update로 잠그고 읽은 값 그대로 쓴다(app_set_dates와 같은 패턴, 동시 수정 덮어쓰기 방지).
-- p_rows·p_daily의 필드 모양(길이·날짜·개수 상한)은 TS가 막는다(app_boundaries_upsert·Task 5와 같은 패턴,
-- db.ts가 too_large를 모르므로) — 여기선 jsonb 배열인지만 본다.
create function public.app_sheet_import(p_actor text, p_city bigint, p_rows jsonb, p_daily jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row record;
  v_day record;
  v_boundary public.boundaries;
  v_new_start date;
  v_new_end date;
  v_assignee text;
  v_updated int := 0;
  v_daily int := 0;
  v_unknown_bids text[] := '{}';
  v_unknown_names text[] := '{}';
  v_bad_rows text[] := '{}';
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_typeof(p_daily) is distinct from 'array' then
    raise exception 'bad_request';
  end if;

  -- bid가 없으면 unknown_bids에 모으고 건너뜀. 효과 날짜(이 행을 적용했을 때의 start_manual/end_manual 또는
  -- 기존 start_auto/end_auto — app_set_dates와 같은 coalesce 비교)가 역전되면 bad_rows에 모으고 행 전체를
  -- 건너뜀(raise 안 함, 계속 진행). 배정 이름이 없거나 비활성이면 unknown_names에 모으고 assignee만 그대로
  -- 두고 나머지(날짜·상태·비고)는 적용한다.
  for v_row in
    select * from jsonb_to_recordset(p_rows)
      as x(bid text, assignee text, status text, "start" date, "end" date, note text)
  loop
    select * into v_boundary from public.boundaries
     where city_id = p_city and bid = v_row.bid for update;
    if not found then
      v_unknown_bids := array_append(v_unknown_bids, v_row.bid);
      continue;
    end if;

    v_new_start := v_row."start";
    v_new_end := v_row."end";
    if coalesce(v_new_start, v_boundary.start_auto) is not null
       and coalesce(v_new_end, v_boundary.end_auto) is not null
       and coalesce(v_new_start, v_boundary.start_auto) > coalesce(v_new_end, v_boundary.end_auto) then
      v_bad_rows := array_append(v_bad_rows, v_row.bid);
      continue;
    end if;

    if v_row.assignee is null then
      v_assignee := null;
    elsif public.is_surveyor(v_row.assignee) then
      v_assignee := v_row.assignee;
    else
      v_unknown_names := array_append(v_unknown_names, v_row.assignee);
      v_assignee := v_boundary.assignee;
    end if;

    -- 완료: manual_done/manual_by(+manual_at, app_set_manual_done과 같은 짝). 진행중: status_auto만.
    -- 진행예정: 둘 다 건드리지 않는다(else 분기가 기존 값을 그대로 쓴다).
    update public.boundaries set
        assignee = v_assignee,
        note = v_row.note,
        start_manual = v_new_start,
        end_manual = v_new_end,
        manual_done = case when v_row.status = '완료' then true else manual_done end,
        manual_by = case when v_row.status = '완료' then p_actor else manual_by end,
        manual_at = case when v_row.status = '완료' then now() else manual_at end,
        status_auto = case when v_row.status = '진행중' then '진행중' else status_auto end
      where city_id = p_city and bid = v_row.bid;
    v_updated := v_updated + 1;
  end loop;

  -- 일일 조사거리(출처 '시트'). 없는 이름을 그대로 넣으면 daily_km.name의 users 참조가 걸려 500으로
  -- 샐 수 있으므로 미리 걸러 unknown_names에 모은다.
  for v_day in
    select * from jsonb_to_recordset(p_daily) as x(day date, name text, km double precision)
  loop
    if not public.is_surveyor(v_day.name) then
      v_unknown_names := array_append(v_unknown_names, v_day.name);
      continue;
    end if;

    insert into public.daily_km (city_id, day, name, km, source)
    values (p_city, v_day.day, v_day.name, v_day.km, '시트')
    on conflict (city_id, day, name) do update set km = excluded.km, source = excluded.source;
    v_daily := v_daily + 1;
  end loop;

  return jsonb_build_object(
    'updated', v_updated,
    'daily', v_daily,
    'unknown_bids', to_jsonb(v_unknown_bids),
    'unknown_names', to_jsonb(v_unknown_names),
    'bad_rows', to_jsonb(v_bad_rows));
end;
$$;

revoke all on function public.app_sheet_import(text, bigint, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.app_sheet_import(text, bigint, jsonb, jsonb) to service_role;
