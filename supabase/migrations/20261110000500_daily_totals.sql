-- 65차: 일일 조사 연장 그래프 — 날마다 조사자 전체 합(daily_done). p_city null = 모든 도시([전체] 탭).
-- 줄마다 main_m·rk4_m·alley_m(37차 뒤) 또는 done_m(37차 전 '구분 없음' 줄)을 그날 합계로 — 웹 dailyTotalM과 같은 규칙.
-- main_m·rk4_m·alley_m = 나눠진 줄만의 합, done_m = 그날 총합(나눠지지 않은 줄은 done_m 그대로). 줄이 없는 날은 빠진다.
-- 범위 from..to(양 끝 포함) ≤ 366일. 활성 사용자 누구나(app_daily_done_for와 같다).
create function public.app_daily_totals(p_actor text, p_city bigint, p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  if p_from is null or p_to is null or p_from > p_to or p_to - p_from > 365 then
    raise exception 'bad_request';
  end if;
  if p_city is not null and not exists (select 1 from public.cities as c where c.id = p_city) then
    raise exception 'not_found';
  end if;
  return coalesce(
    (select jsonb_agg(jsonb_build_object('day', t.day, 'main_m', t.main_m, 'rk4_m', t.rk4_m, 'alley_m', t.alley_m, 'done_m', t.done_m)
                      order by t.day)
       from (select d.day,
                    sum(case when d.main_m is null then 0 else d.main_m end) as main_m,
                    sum(case when d.main_m is null then 0 else coalesce(d.rk4_m, 0) end) as rk4_m,
                    sum(case when d.main_m is null then 0 else coalesce(d.alley_m, 0) end) as alley_m,
                    sum(case when d.main_m is null then d.done_m
                             else d.main_m + coalesce(d.rk4_m, 0) + coalesce(d.alley_m, 0) end) as done_m
               from public.daily_done as d
              where (p_city is null or d.city_id = p_city) and d.day between p_from and p_to
              group by d.day) as t),
    '[]'::jsonb);
end;
$$;

revoke all on function public.app_daily_totals(text, bigint, date, date) from public, anon, authenticated;
grant execute on function public.app_daily_totals(text, bigint, date, date) to service_role;
