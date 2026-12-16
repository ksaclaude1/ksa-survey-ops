-- Task 19(시트 기록 가져오기 화면): 화면이 "이미 가져온 적이 있는지"(R9 재가져오기 경고)를 보여주려고
-- cities.sheet_imported_at 추가. app_sheet_import가 성공할 때마다(행이 0개여도) now()로 찍는다 —
-- 20261103000600_sheet.sql은 고치지 않고 여기서 create or replace한다(Ruling R1).
alter table public.cities add column sheet_imported_at timestamptz;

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

-- app_dashboard 확장: sheet_imported_at 추가. 20261103000700_assign.sql은 고치지 않고 여기서
-- create or replace한다(Ruling R1) — 같은 함수 객체라 revoke/grant는 그대로 유지된다.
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
begin
  v_me := public.app_me(p_actor);

  v_cities := coalesce(
    (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c),
    '[]'::jsonb);
  v_deadline := coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb);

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
      'surveyors', '[]'::jsonb, 'submissions', '[]'::jsonb,
      'boundaries', '[]'::jsonb, 'daily', '[]'::jsonb);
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
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_today),
      '[]'::jsonb),
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'bid', b.bid, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
          'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m, 'manual_done', b.manual_done,
          'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
          'note', b.note) order by b.bid collate "C")
         from public.v_boundaries as b where b.city_id = v_city.id),
      '[]'::jsonb),
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.day desc, d.name collate "C")
         from public.daily_km as d where d.city_id = v_city.id),
      '[]'::jsonb)
  );
end;
$$;
