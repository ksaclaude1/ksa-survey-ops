-- 70차(사용자 "리야드 1차, 2차 그래프는 바운더리 현황 완료 날짜를 기반으로 맞춰서 넣어줘"): 일일 조사 연장 그래프 — 도시마다 한 규칙.
--   그래프 범위(p_from..p_to = 조사기간) 안에 그 도시 daily_done 합이 0보다 큰 날이 하루라도 있으면 daily_done(65차 그대로),
--   하나도 없으면 '완료일 기준' — 상태 완료 바운더리마다 보이는 완료일(v_boundaries end_date)에 그 바운더리 연장(length_m).
--   한 도시에 두 출처를 섞지 않는다. 센 연장 = 총 연장과 같은 규칙(시트 총 연장 도시는 메인 칸 빼고 — 웹 combinedKpi·고리와 같이).
--   나눔: 메인 = 메인 칸 연장, 골목 = RK4(rk4_length_m ?? rk4_total_m, 연장까지) + 나머지, RK4를 모르면 '구분 없음'(done_m만).
--   [전체](p_city null) = 도시마다 자기 방식으로 센 것을 날마다 더한다.
-- 돌려주는 모양: {days: [{day, main_m, rk4_m, alley_m, done_m}], end_cities: [완료일 기준으로 막대가 생긴 도시 이름]} — 65차 배열에서 바뀜(웹은 둘 다 읽는다).
-- 20261110000500_daily_totals.sql app_daily_totals 본문에서.
create or replace function public.app_daily_totals(p_actor text, p_city bigint, p_from date, p_to date)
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
  return (
    with cs as (
      select c.id, c.name, c.total_src,
             not exists (select 1 from public.daily_done as d
                          where d.city_id = c.id and d.day between p_from and p_to
                            and (case when d.main_m is null then d.done_m
                                      else d.main_m + coalesce(d.rk4_m, 0) + coalesce(d.alley_m, 0) end) > 0) as by_end
        from public.cities as c
       where p_city is null or c.id = p_city),
    -- 줄(main_m null = 나뉘지 않은 줄)
    lines as (
      select d.city_id, d.day, d.main_m, d.rk4_m, d.alley_m, d.done_m
        from public.daily_done as d join cs on cs.id = d.city_id and not cs.by_end
       where d.day between p_from and p_to
      union all
      -- ponytail: 56차 속성 골목길(alley_length_m)은 안 본다 — RK4 + 나머지로만. 속성 값과 다르게 나뉠 수 있음.
      select b.city_id, b.end_date,
             case when b.kind = 'main' then b.length_m when r.rk4 is null then null else 0 end,
             case when b.kind = 'main' then 0 else r.rk4 end,
             case when b.kind = 'main' then 0 else b.length_m - r.rk4 end,
             b.length_m
        from public.v_boundaries as b
        join cs on cs.id = b.city_id and cs.by_end
        cross join lateral (select case when coalesce(b.rk4_length_m, b.rk4_total_m) is not null -- least는 null을 건너뛴다
                                    then least(coalesce(b.rk4_length_m, b.rk4_total_m), b.length_m) end as rk4) as r
       where b.status = '완료' and b.end_date between p_from and p_to and coalesce(b.length_m, 0) > 0
         and (cs.total_src is distinct from '시트' or b.kind is distinct from 'main'))
    select jsonb_build_object(
      'days', coalesce((
        select jsonb_agg(jsonb_build_object('day', t.day, 'main_m', t.main_m, 'rk4_m', t.rk4_m, 'alley_m', t.alley_m, 'done_m', t.done_m)
                         order by t.day)
          from (select l.day,
                       sum(case when l.main_m is null then 0 else l.main_m end) as main_m,
                       sum(case when l.main_m is null then 0 else coalesce(l.rk4_m, 0) end) as rk4_m,
                       sum(case when l.main_m is null then 0 else coalesce(l.alley_m, 0) end) as alley_m,
                       sum(case when l.main_m is null then l.done_m
                                else l.main_m + coalesce(l.rk4_m, 0) + coalesce(l.alley_m, 0) end) as done_m
                  from lines as l group by l.day) as t), '[]'::jsonb),
      -- 완료일 기준으로 막대가 하나라도 생긴 도시만(빈 도시는 안 적는다)
      'end_cities', coalesce((select jsonb_agg(cs.name order by cs.name collate "C") from cs
                               where cs.by_end and exists (select 1 from lines as l where l.city_id = cs.id)), '[]'::jsonb)));
end;
$$;
