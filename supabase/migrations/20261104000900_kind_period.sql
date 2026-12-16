-- 종류별 배분 기간(사용자 요청 2026-11-04): 메인도로 조사기간을 따로 둔다(null = 도시 조사기간을 그대로 씀).
-- 골목길은 기존 cities.period_from/to(화면에서만 '골목길 조사기간'). 설정은 app_city_set_main_period(기존
-- app_city_set_period와 같은 규칙 — 인자를 늘려 오버로드하면 PostgREST가 4인자 호출에서 후보를 못 고른다).
-- app_dashboard: main_period_from/to + last_assign {main, alley} — 종류별 마지막 '미취소' run의 params
-- (종류 = 첫 항목 bid 접두어 'M-' ⇔ main, assign_apply가 한 run에 한 종류만 받고 접두어 규칙은 import가 강제).
alter table public.cities
  add column main_period_from date,
  add column main_period_to date,
  add constraint cities_main_period_from_to_check check (main_period_from <= main_period_to);

create function public.app_city_set_main_period(p_actor text, p_city bigint, p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if (p_from is null) is distinct from (p_to is null) then
    raise exception 'bad_request';
  end if;
  if p_from is not null and p_from > p_to then
    raise exception 'bad_request';
  end if;

  update public.cities set main_period_from = p_from, main_period_to = p_to where id = p_city;

  return jsonb_build_object('main_period_from', p_from, 'main_period_to', p_to);
end;
$$;

revoke all on function public.app_city_set_main_period(text, bigint, date, date) from public, anon, authenticated;
grant execute on function public.app_city_set_main_period(text, bigint, date, date) to service_role;

-- app_dashboard: 20261104000300_main_road.sql(마지막 정의)의 본문 + main_period_from/to·last_assign.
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
      'period_from', null::date, 'period_to', null::date, 'main_period_from', null::date, 'main_period_to', null::date,
      'last_assign', jsonb_build_object('main', null::jsonb, 'alley', null::jsonb), 'locals', '[]'::jsonb, 'main_road_k', null::jsonb,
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
      '[]'::jsonb)
  );
end;
$$;

-- 되돌리기는 특정 run만(리뷰 I1): 토스트가 assign_apply의 run_id를 p_run으로 보낸다. 그 도시의 마지막 미취소 run이
-- p_run이 아니면 'stale'(연타·다른 관리자의 다른 종류 배분이 그 뒤에 있으면 그걸 되돌리지 않게). p_run null = 예전
-- 동작(옛 Edge의 2인자 호출). 2인자 버전은 지워 오버로드 모호성을 없앤다. 본문 = 20261104000300_main_road.sql + 검사.
drop function public.app_assign_undo(text, bigint);

create function public.app_assign_undo(p_actor text, p_city bigint, p_run bigint default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_run public.assign_runs;
  v_item record;
  v_row public.boundaries;
  v_prev jsonb;
  v_restored int := 0;
  v_skipped int := 0;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;

  select * into v_run from public.assign_runs
   where city_id = p_city and undone_at is null
   order by id desc limit 1 for update;
  if p_run is not null and v_run.id is distinct from p_run then
    raise exception 'stale'; -- 그 run이 이미 되돌려졌거나 다른 run이 그 뒤에 있다
  end if;
  if not found then
    return jsonb_build_object('restored', 0, 'skipped', 0);
  end if;

  for v_item in select * from jsonb_to_recordset(v_run.items) as x(bid text, name text) order by x.bid loop
    select * into v_row from public.boundaries where city_id = p_city and bid = v_item.bid for update;
    if found and v_row.assignee = v_item.name then
      v_prev := v_run.prev -> v_item.bid;
      if jsonb_typeof(v_prev) = 'object' then
        update public.boundaries set assignee = v_prev ->> 'assignee', week = (v_prev ->> 'week')::int
         where city_id = p_city and bid = v_item.bid;
      else
        update public.boundaries set assignee = (v_run.prev ->> v_item.bid)
         where city_id = p_city and bid = v_item.bid;
      end if;
      v_restored := v_restored + 1;
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  update public.assign_runs set undone_at = now() where id = v_run.id;

  return jsonb_build_object('restored', v_restored, 'skipped', v_skipped);
end;
$$;

revoke all on function public.app_assign_undo(text, bigint, bigint) from public, anon, authenticated;
grant execute on function public.app_assign_undo(text, bigint, bigint) to service_role;
