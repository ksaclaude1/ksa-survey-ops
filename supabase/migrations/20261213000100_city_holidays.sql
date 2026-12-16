-- 12-13(사용자 「휴무일도 도시마다 지정할 수 있게 … 디폴트는 일,월로 냅두고 도시마다 따로」): 도시 휴무 = cities.holidays
-- (null = 기본 settings 'holidays'를 따름, 모양은 holidays_value()와 같은 {weekly, dates}).
-- 대시보드 함수 본문은 그대로 두고 Edge(app.ts withCityHolidays)가 응답의 holidays를 이 도시 값으로 바꾼다 —
-- 화면(holidaysOf(dash))·배분·주차·차트는 고칠 것 없이 그 도시 휴무를 쓴다. 계산 러너는 compute_holidays(p_city_id).
-- 되돌리기: drop function public.city_holidays(bigint), public.app_city_holidays_set(text, bigint, jsonb),
--           public.compute_holidays(bigint); alter table public.cities drop column holidays;
alter table public.cities add column if not exists holidays jsonb;

-- 도시 값이 모양에 맞을 때만(아니면 null = 기본).
create or replace function public.city_holidays_own(p_city_id bigint) returns jsonb
language sql stable security definer set search_path = public
as $$
  select c.holidays from public.cities as c
   where c.id = p_city_id and jsonb_typeof(c.holidays) = 'object'
     and jsonb_typeof(c.holidays -> 'weekly') = 'array' and jsonb_typeof(c.holidays -> 'dates') = 'array'
$$;
revoke all on function public.city_holidays_own(bigint) from public, anon, authenticated;

-- Edge 대시보드용: {default: 기본, city: 이 도시 값 | null}
create or replace function public.city_holidays(p_city_id bigint) returns jsonb
language sql stable security definer set search_path = public
as $$ select jsonb_build_object('default', public.holidays_value(), 'city', public.city_holidays_own(p_city_id)) $$;
revoke all on function public.city_holidays(bigint) from public, anon, authenticated;
grant execute on function public.city_holidays(bigint) to service_role;

-- 계산 러너용: 이 도시 휴무(없으면 기본). 인자 없는 compute_holidays()는 그대로(옛 러너).
create or replace function public.compute_holidays(p_city_id bigint) returns jsonb
language sql stable security definer set search_path = public
as $$ select coalesce(public.city_holidays_own(p_city_id), public.holidays_value()) $$;
revoke all on function public.compute_holidays(bigint) from public, anon, authenticated;
grant execute on function public.compute_holidays(bigint) to service_role;

-- 관리자: 도시 휴무 저장(p_value null = 기본 따르기). 모양은 TS(app.ts holidaysArg)가 엄격하게, 여기선 겉모양만.
create or replace function public.app_city_holidays_set(p_actor text, p_city_id bigint, p_value jsonb) returns jsonb
language plpgsql security definer set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if jsonb_typeof(p_value) = 'null' then
    p_value := null; -- RPC로 온 JSON null = SQL null(기본 따르기)
  end if;
  if p_value is not null and (jsonb_typeof(p_value) is distinct from 'object'
     or jsonb_typeof(p_value -> 'weekly') is distinct from 'array' or jsonb_typeof(p_value -> 'dates') is distinct from 'array'
     or length(p_value::text) > 20000) then
    raise exception 'bad_request';
  end if;
  update public.cities set holidays = p_value where id = p_city_id;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('city_id', p_city_id, 'holidays', p_value);
end;
$$;
revoke all on function public.app_city_holidays_set(text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.app_city_holidays_set(text, bigint, jsonb) to service_role;
