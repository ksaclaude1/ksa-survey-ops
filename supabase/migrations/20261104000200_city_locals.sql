-- Task 26 B(3x3 메시 지역 여러 개 + 새 지역 이름, 사용자 2026-11-04): 도시 가져오기에서 고른 지역 이름들을 도시에
-- 남긴다(메시 DBF의 local 값 또는 새로 친 이름 — 친 그대로). [도시 설정]이 읽기 전용으로 보여 준다.
alter table public.cities add column locals text[] not null default '{}';

-- app_city_set_total에 p_locals를 더한다. 인자 목록이 바뀌면 create or replace가 아니라 새 함수(오버로드)가 돼
-- 4개 인자 호출이 모호해지므로 옛 것을 지우고 다시 만든다 — p_locals 기본값 null이라 옛 4개 인자 호출도 그대로 된다.
-- p_locals null = 지역은 그대로 두고 총 연장만(도시 설정의 [해제]). 총 연장 규칙은 20261103000500_import.sql과 같다:
-- 새 지역만 고르면(메시 칸 0개) 화면이 total_m null로 보내 바운더리 합으로 돌아가지만 지역 이름은 남는다.
drop function public.app_city_set_total(text, bigint, double precision, text);

create function public.app_city_set_total(
  p_actor text, p_city bigint, p_total_m double precision, p_src text, p_locals text[] default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_src text;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if p_total_m is not null and p_total_m < 0 then
    raise exception 'bad_request';
  end if;
  if p_total_m is not null and p_src not in ('메시', '시트') then
    raise exception 'bad_request';
  end if;
  -- TS localsArg와 같은 이중 방어: 50개까지, 이름마다 1~60자, null 없음.
  if p_locals is not null and (cardinality(p_locals) > 50
      or exists (select 1 from unnest(p_locals) as x where x is null or char_length(x) not between 1 and 60)) then
    raise exception 'bad_request';
  end if;

  v_src := case when p_total_m is null then null else p_src end;
  update public.cities
     set total_m = p_total_m, total_src = v_src, locals = coalesce(p_locals, locals)
   where id = p_city;

  return jsonb_build_object('total_m', p_total_m, 'total_src', v_src);
end;
$$;

revoke all on function public.app_city_set_total(text, bigint, double precision, text, text[]) from public, anon, authenticated;
grant execute on function public.app_city_set_total(text, bigint, double precision, text, text[]) to service_role;

-- app_dashboard 확장: locals 추가. 20261103001000_city_period.sql(마지막 정의)의 본문을 그대로 옮겨 locals만 더한다
-- (Ruling R1) — 같은 함수 객체라 revoke/grant는 그대로 유지된다.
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
      'period_from', null::date, 'period_to', null::date, 'locals', '[]'::jsonb,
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
    'locals', to_jsonb(v_city.locals),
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
