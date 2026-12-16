-- 80차(사용자 "메인도로 계획과 골목길 계획을 다른 색으로 선그래프로 … 일일조사현황은 막대그래프로 … 같은 그래프 안에"):
-- 계획표(N1 일정표 = 메인도로·골목길 누적)를 날마다 두 몫으로도 저장한다. plan_m(합)은 그대로 — 71차 CSV처럼 나누지 않은 계획은 둘 다 null.
-- app_plan_get은 값이 있을 때만 main_m·alley_m을 돌려준다(jsonb_strip_nulls — 71차 모양 그대로, 웹이 먼저 배포돼도 된다).
-- [전체](p_city null)는 날마다 도시 합 — 나눈 도시 몫만 더한다(나누지 않은 도시 몫은 plan_m에만).
alter table public.plan_daily
  add column main_m double precision check (main_m >= 0),
  add column alley_m double precision check (alley_m >= 0);

-- 20261110008000 정의에서 출발: 넣을 때 main_m·alley_m(없으면 null)도.
create or replace function public.app_plan_set(p_actor text, p_city bigint, p_rows jsonb)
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
  insert into public.plan_daily (city_id, day, plan_m, main_m, alley_m)
    select p_city, (r->>'day')::date, (r->>'plan_m')::double precision,
           (r->>'main_m')::double precision, (r->>'alley_m')::double precision
      from jsonb_array_elements(p_rows) as r;
  get diagnostics v_n = row_count;
  return jsonb_build_object('count', v_n);
end;
$$;

-- 20261110008000 정의에서 출발: main_m·alley_m 합(전부 null이면 null → 빠짐).
create or replace function public.app_plan_get(p_actor text, p_city bigint)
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
    select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('day', t.day, 'plan_m', t.plan_m, 'main_m', t.main_m, 'alley_m', t.alley_m)) order by t.day)
      from (select p.day, sum(p.plan_m) as plan_m, sum(p.main_m) as main_m, sum(p.alley_m) as alley_m
              from public.plan_daily as p
             where p_city is null or p.city_id = p_city group by p.day) as t), '[]'::jsonb);
end;
$$;
