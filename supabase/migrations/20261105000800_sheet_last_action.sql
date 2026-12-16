-- 최종 리뷰 I2: 시트 가져오기도 "마지막 행동이 최종"(spec §7)에 들어간다. 20261103000900_sheet_mark.sql의
-- app_sheet_import 본문 그대로 + 바뀌는 날짜의 start_manual_at/end_manual_at = now()(안 찍으면 계산이 한 번 찍은
-- 자동 날짜가 이겨 가져온 날짜가 안 보임) + 날짜 검사는 보이는 값(eff_start/eff_end, app_set_dates와 같게) +
-- '진행중'이 status_auto를 실제로 바꾸면 status_auto_at = now(). 권한은 create or replace라 그대로.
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

  -- bid가 없으면 unknown_bids에 모으고 건너뜀. 보이는 날짜(이 행을 적용했을 때의 eff_start/eff_end —
  -- app_set_dates와 같은 규칙)가 역전되면 bad_rows에 모으고 행 전체를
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
    -- 바뀌는 날짜만 수동 행동(*_manual_at = now()) — 지운 것도 행동. 같은 값을 다시 가져오면 at은 그대로.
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

    -- 완료: manual_done/manual_by(+manual_at, app_set_manual_done과 같은 짝). 진행중: status_auto만.
    -- 진행예정: 둘 다 건드리지 않는다(else 분기가 기존 값을 그대로 쓴다).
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
        status_auto = case when v_row.status = '진행중' then '진행중' else status_auto end,
        status_auto_at = case when v_row.status = '진행중' and status_auto is distinct from '진행중' then now()
                              else status_auto_at end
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

  -- R9: 화면이 이 도시에서 가져오기를 한 번이라도 했는지 보고 재가져오기 경고를 띄운다. 행이 0개인
  -- 호출(둘 다 빈 배열)도 "가져오기를 눌렀다"는 사실은 그대로이므로 찍는다.
  update public.cities set sheet_imported_at = now() where id = p_city;

  return jsonb_build_object(
    'updated', v_updated,
    'daily', v_daily,
    'unknown_bids', to_jsonb(v_unknown_bids),
    'unknown_names', to_jsonb(v_unknown_names),
    'bad_rows', to_jsonb(v_bad_rows));
end;
$$;
