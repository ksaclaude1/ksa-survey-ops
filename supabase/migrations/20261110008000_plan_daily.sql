-- 71차(사용자 "계획 그래프 하나 일일조사완료 그래프 하나로 … 계획표는 엑셀로 업로드 해줄게"): 도시마다 날짜별 계획 연장(m).
-- 웹이 엑셀·CSV를 읽어(칸 고르기) 날마다 한 줄로 보낸다. app_plan_set = 관리자, 그 도시 계획을 통째로 바꾼다(함수 하나 = 트랜잭션 하나).
-- app_plan_get = 활성 사용자 누구나, 도시 하나 또는 p_city null([전체] — 날마다 모든 도시 합).
create table public.plan_daily (
  city_id bigint references public.cities on delete cascade,
  day date,
  plan_m double precision not null check (plan_m >= 0),
  primary key (city_id, day)
);
alter table public.plan_daily enable row level security;
revoke all on public.plan_daily from public, anon, authenticated;

-- p_rows = [{day, plan_m}] (Edge가 모양·날짜·중복을 먼저 본다). [] = 계획 지우기. 돌려주는 값 = {count}.
create function public.app_plan_set(p_actor text, p_city bigint, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'bad_request';
  end if;
  delete from public.plan_daily where city_id = p_city;
  insert into public.plan_daily (city_id, day, plan_m)
    select p_city, (r->>'day')::date, (r->>'plan_m')::double precision from jsonb_array_elements(p_rows) as r;
  get diagnostics v_n = row_count;
  return jsonb_build_object('count', v_n);
end;
$$;
revoke all on function public.app_plan_set(text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.app_plan_set(text, bigint, jsonb) to service_role;

-- [{day, plan_m}] 날짜 순. p_city null = 모든 도시 날마다 합.
create function public.app_plan_get(p_actor text, p_city bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  if p_city is not null and not exists (select 1 from public.cities as c where c.id = p_city) then
    raise exception 'not_found';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('day', t.day, 'plan_m', t.plan_m) order by t.day)
      from (select p.day, sum(p.plan_m) as plan_m from public.plan_daily as p
             where p_city is null or p.city_id = p_city group by p.day) as t), '[]'::jsonb);
end;
$$;
revoke all on function public.app_plan_get(text, bigint) from public, anon, authenticated;
grant execute on function public.app_plan_get(text, bigint) to service_role;
