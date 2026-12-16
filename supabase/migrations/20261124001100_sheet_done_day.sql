-- 125차(사용자 2026-11-24 「오늘 24일 실적은 … 오늘 올린 rst 기준으로 되살려줘. 해당 rst들의 행만 건드리는 거다??」): 시트 '완료'의
-- 사람 완료일이 가져온 날(status_manual_at)로 잡혀, 그날 계산이 시트 완료 바운더리 링크 전부를 그날 실적('done')으로 세고
-- 늦은 완료 따라잡기가 지난 날을 다시 돌릴 수 있었다. 시트 완료일을 사람 완료일로 쓰고, 그날이 오늘 전이면 기록된 것으로 둔다.
-- 함수는 20261124001000_sheet_field_complete.sql 정의를 그대로 복사해 세 열만 더했다. 같은 시트를 다시 가져오면 이미 가져온 행도 고쳐진다.
create or replace function public.app_sheet_import(p_actor text, p_city bigint, p_rows jsonb, p_daily jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row record;
  v_day record;
  v_boundary public.boundaries;
  v_new public.boundaries;
  v_new_start date;
  v_new_end date;
  v_assignee text;
  v_field boolean;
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
    -- Codex 102 high: 시트 날짜가 화면에 보이는 날짜와 같으면 사람 날짜·시각을 건드리지 않는다(내보낸 시트를 그대로 다시 가져와도
    -- 자동 시작일이 사람 날짜로 바뀌며 시각이 올라가 앞서 고른 「완료」를 이기지 않게).
    if v_new_start is not distinct from public.eff_start(v_boundary) then v_new_start := v_boundary.start_manual; end if;
    if v_new_end is not distinct from public.eff_end(v_boundary) then v_new_end := v_boundary.end_manual; end if;
    v_new := v_boundary;
    v_new.start_manual := v_new_start;
    v_new.end_manual := v_new_end;
    if v_new_start is distinct from v_boundary.start_manual then
      v_new.start_manual_at := now();
    end if;
    if v_new_end is distinct from v_boundary.end_manual then
      v_new.end_manual_at := now();
    end if;
    if public.eff_start(v_new) > public.eff_end(v_new) then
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
    -- 124차: 현장 조사자 바운더리도 '완료' = 완료(114차 규칙) — 현장 완료는 완료 트리거(boundaries_zzz_field_on_complete)가 켠다. 아래 v_field 켬은
    -- 이미 켜져 있으면 그대로라 남겨 둔다.
    v_field := v_row.status = '완료' and public.is_field(v_assignee);

    update public.boundaries set
        assignee = v_assignee,
        note = v_row.note,
        start_manual = v_new_start,
        start_manual_at = v_new.start_manual_at,
        end_manual = v_new_end,
        end_manual_at = v_new.end_manual_at,
        manual_done = case when v_row.status = '완료' then true else manual_done end,
        manual_by = case when v_row.status = '완료' then p_actor else manual_by end,
        manual_at = case when v_row.status = '완료' then now() else manual_at end,
        -- 125차: 사람 완료일 = 시트 완료일(없으면 예전처럼 가져온 날). 그날 전이면 이미 기록된 것으로(manual_rk4_day) — 계산이 지난 날을
        -- 다시 돌리거나 그 링크를 오늘 실적으로 세지 않게. manual_done_on_at은 status_manual_at과 같아야 이긴다(manual_done_day):
        -- 처음 완료면 트리거가 status_manual_at = manual_at(now()), 이미 완료면 status_manual_at은 그대로.
        manual_done_on = case when v_row.status = '완료' and public.eff_end(v_new) is not null then public.eff_end(v_new) else manual_done_on end,
        manual_done_on_at = case when v_row.status = '완료' and public.eff_end(v_new) is not null
                                 then case when manual_done then status_manual_at else now() end else manual_done_on_at end,
        manual_rk4_day = case when v_row.status = '완료' and public.eff_end(v_new) < (now() at time zone 'Asia/Riyadh')::date
                              then public.eff_end(v_new) else manual_rk4_day end,
        status_auto = case when v_row.status = '진행중' then '진행중' else status_auto end,
        status_auto_at = case when v_row.status = '진행중' and status_auto is distinct from '진행중' then now()
                              else status_auto_at end
      where city_id = p_city and bid = v_row.bid;
    -- Codex 102 medium: 현장 완료는 담당을 바꾼 쓰기 뒤에 따로 켠다(같은 쓰기면 담당 바뀜 트리거가 바로 끈다). 이미 켜져 있으면 그대로.
    if v_field then
      update public.boundaries set field_done = true,
          field_done_at = case when v_new_end is not null then (v_new_end + time '12:00') at time zone 'Asia/Riyadh' else now() end,
          field_done_by = p_actor
        where city_id = p_city and bid = v_row.bid and not field_done;
    end if;
    v_updated := v_updated + 1;
  end loop;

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

  update public.cities set sheet_imported_at = now() where id = p_city;

  return jsonb_build_object(
    'updated', v_updated,
    'daily', v_daily,
    'unknown_bids', to_jsonb(v_unknown_bids),
    'unknown_names', to_jsonb(v_unknown_names),
    'bad_rows', to_jsonb(v_bad_rows));
end;
$$;
