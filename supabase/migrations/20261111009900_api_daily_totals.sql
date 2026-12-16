-- 95차(사용자 2026-11-11 연동 요청 "② 일별 계획 및 실적 데이터 — 메인도로/골목길 계획(km)·실적(km), 일별 합계, 누적 진척률(%)",
-- "① … 연장 데이터(km)"): 외부 API에 날마다 한 줄 GET /api/v1/daily_totals + /boundaries 행에 km 필드 + compute.finished에 그날 합계.
--
-- 실적 = 홈 화면 일일 조사 연장 그래프(app_daily_totals, 70차)와 같은 계산 — 본문을 daily_totals_core로 옮기고 app_daily_totals는
--   사용자 확인 + core 호출로 바꾼다(숫자가 화면과 갈라지지 않게 한 곳).
-- 계획 = 홈 그래프와 같은 계획표(plan_daily, 71·80차 — [계획표 올리기]로 올린 N1 일정표). 메인도로·골목길 몫은 나눠 올린 계획만.
-- 누적·진척률 = 홈 '계획 대비 누적' 그래프(web/js/lib/dailychart.js cumulativeSeries·cumulativePct)와 같은 규칙:
--   골목 누적 = 완료일까지 끝난 골목 바운더리 연장 합(84차), 메인 누적 = max(조사DB 메인 실적 누적, 완료일까지 끝난 메인 바운더리 연장 합)(89차),
--   진척률 100 = 계획표 끝(조사기간 마지막 날)까지의 누적 계획. 그래프 규칙을 바꾸면 여기도 바꾼다.

-- app_daily_totals(20261110007000) 본문 그대로, 사용자 확인만 뺌.
create function public.daily_totals_core(p_city bigint, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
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
    lines as (
      select d.city_id, d.day, d.main_m, d.rk4_m, d.alley_m, d.done_m
        from public.daily_done as d join cs on cs.id = d.city_id and not cs.by_end
       where d.day between p_from and p_to
      union all
      select b.city_id, b.end_date,
             case when b.kind = 'main' then b.length_m when r.rk4 is null then null else 0 end,
             case when b.kind = 'main' then 0 else r.rk4 end,
             case when b.kind = 'main' then 0 else b.length_m - r.rk4 end,
             b.length_m
        from public.v_boundaries as b
        join cs on cs.id = b.city_id and cs.by_end
        cross join lateral (select case when coalesce(b.rk4_length_m, b.rk4_total_m) is not null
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
      'end_cities', coalesce((select jsonb_agg(cs.name order by cs.name collate "C") from cs
                               where cs.by_end and exists (select 1 from lines as l where l.city_id = cs.id)), '[]'::jsonb)));
end;
$$;

create or replace function public.app_daily_totals(p_actor text, p_city bigint, p_from date, p_to date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  return public.daily_totals_core(p_city, p_from, p_to);
end;
$$;

-- 날마다 한 줄(p_from..p_to 모든 날, 0인 날 포함). 그날 막대(실적) + 계획 + 누적 + 진척률.
-- 계산 범위는 요청과 상관없이 홈 그래프와 같게 고정(web/js/lib/dailychart.js chartRange, Codex 리뷰): 조사기간이 있으면 시작~끝(끝에서 366일까지),
-- 없으면 오늘(리야드)까지 30일. 실적 출처(daily_done / 완료일 기준)·누적 시작·진척률 분모를 이 범위로 정하고, 요청한 날만 잘라 준다 —
-- 그래서 같은 날은 조회 범위·웹훅과 상관없이 같은 값. 범위 밖 날은 그날 계획(plan_km 등)만, 실적·누적·진척률은 null. 오늘 뒤 날은 실적 null.
create function public.api_daily_totals_rows(p_city bigint, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_city public.cities;
  v_start date;
  v_end date;
  v_today date := (now() at time zone 'Asia/Riyadh')::date;
  v_core jsonb;
  v_split boolean;
  v_base_main double precision;
  v_base_alley double precision;
  v_base_total double precision;
begin
  select * into v_city from public.cities where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  if p_from is null or p_to is null or p_from > p_to then
    raise exception 'bad_request';
  end if;
  if v_city.period_from is not null and v_city.period_to is not null and v_city.period_from <= v_city.period_to then
    v_end := v_city.period_to;
    v_start := greatest(v_city.period_from, v_city.period_to - 365);
  else
    v_end := v_today;
    v_start := v_today - 29;
  end if;
  v_core := public.daily_totals_core(p_city, v_start, v_end);
  select bool_or(p.main_m is not null), coalesce(sum(p.main_m), 0), coalesce(sum(p.alley_m), 0), coalesce(sum(p.plan_m), 0)
    into v_split, v_base_main, v_base_alley, v_base_total
    from public.plan_daily as p where p.city_id = p_city and p.day between v_start and v_end;
  v_split := coalesce(v_split, false);
  return (
    with a as (
      select (e ->> 'day')::date as day, (e ->> 'main_m')::double precision as main_m, (e ->> 'rk4_m')::double precision as rk4_m,
             (e ->> 'alley_m')::double precision as alley_m, (e ->> 'done_m')::double precision as done_m
        from jsonb_array_elements(v_core -> 'days') as e),
    fin as (select v.kind = 'main' as is_main, v.end_date, coalesce(v.length_m, 0) as m
              from public.v_boundaries as v where v.city_id = p_city and v.status = '완료' and v.end_date is not null),
    t as (
      select s.day, (s.day > v_today or s.day not between v_start and v_end) as future, s.day between v_start and v_end as inside, p.plan_m, p.main_m as plan_main, p.alley_m as plan_alley,
             coalesce(a.main_m, 0) as main_done, coalesce(a.rk4_m, 0) as rk4_done,
             coalesce(a.rk4_m, 0) + coalesce(a.alley_m, 0) as alley_done, coalesce(a.done_m, 0) as done,
             greatest(0, coalesce(a.done_m, 0) - coalesce(a.main_m, 0) - coalesce(a.rk4_m, 0) - coalesce(a.alley_m, 0)) as other_done,
             (select coalesce(sum(x.plan_m), 0) from public.plan_daily as x where x.city_id = p_city and x.day between v_start and s.day) as cp_total,
             (select coalesce(sum(x.main_m), 0) from public.plan_daily as x where x.city_id = p_city and x.day between v_start and s.day) as cp_main,
             (select coalesce(sum(x.alley_m), 0) from public.plan_daily as x where x.city_id = p_city and x.day between v_start and s.day) as cp_alley,
             greatest((select coalesce(sum(x.main_m), 0) from a as x where x.day <= s.day),
                      (select coalesce(sum(f.m), 0) from fin as f where f.is_main and f.end_date <= s.day)) as cd_main,
             (select coalesce(sum(f.m), 0) from fin as f where not f.is_main and f.end_date <= s.day) as cd_alley
        from (select g::date as day from generate_series(p_from, p_to, interval '1 day') as g) as s
        left join a on a.day = s.day
        left join public.plan_daily as p on p.city_id = p_city and p.day = s.day),
    k as (select t.*, case when t.future then null else t.cd_main + t.cd_alley end as cd_total from t)
    select coalesce(jsonb_agg(jsonb_build_object(
             'city', v_city.name, 'city_id', v_city.id, 'day', k.day,
             'plan_km', round((coalesce(k.plan_m, 0) / 1000)::numeric, 3),
             'main_plan_km', case when v_split then round((coalesce(k.plan_main, 0) / 1000)::numeric, 3) end,
             'alley_plan_km', case when v_split then round((coalesce(k.plan_alley, 0) / 1000)::numeric, 3) end,
             'done_km', case when not k.future then round((k.done / 1000)::numeric, 3) end,
             'main_done_km', case when not k.future then round((k.main_done / 1000)::numeric, 3) end,
             'alley_done_km', case when not k.future then round((k.alley_done / 1000)::numeric, 3) end,
             'alley_rk4_done_km', case when not k.future then round((k.rk4_done / 1000)::numeric, 3) end,
             'other_done_km', case when not k.future then round((k.other_done / 1000)::numeric, 3) end,
             'cum_plan_km', case when k.inside then round((k.cp_total / 1000)::numeric, 3) end,
             'cum_main_plan_km', case when v_split and k.inside then round((k.cp_main / 1000)::numeric, 3) end,
             'cum_alley_plan_km', case when v_split and k.inside then round((k.cp_alley / 1000)::numeric, 3) end,
             'cum_done_km', round((k.cd_total / 1000)::numeric, 3),
             'cum_main_done_km', case when not k.future then round((k.cd_main / 1000)::numeric, 3) end,
             'cum_alley_done_km', case when not k.future then round((k.cd_alley / 1000)::numeric, 3) end,
             'plan_total_km', round(((case when v_split then v_base_main + v_base_alley else v_base_total end) / 1000)::numeric, 3),
             'progress_pct', case when (case when v_split then v_base_main + v_base_alley else v_base_total end) > 0 and not k.future
                                  then round((k.cd_total / (case when v_split then v_base_main + v_base_alley else v_base_total end) * 100)::numeric, 1) end,
             'main_progress_pct', case when v_split and v_base_main > 0 and not k.future then round((k.cd_main / v_base_main * 100)::numeric, 1) end,
             'alley_progress_pct', case when v_split and v_base_alley > 0 and not k.future then round((k.cd_alley / v_base_alley * 100)::numeric, 1) end)
             order by k.day), '[]'::jsonb)
      from k);
end;
$$;

create function public.api_daily_totals(p_city text, p_from date, p_to date)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$ select public.api_daily_totals_rows(public.api_city_id(p_city), p_from, p_to) $$;

-- /boundaries 행(웹훅 boundary(ies).changed·compute.finished도 이 모양): 20261105001400 그대로 + length_km·done_km.
create or replace function public.api_boundary_rows(p_city bigint, p_kind text, p_status text, p_since timestamptz, p_bid text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(r.j order by r.bid collate "C"), '[]'::jsonb)
    from (
      select v.bid, jsonb_build_object(
               'city', c.name, 'city_id', c.id, 'bid', v.bid, 'kind', v.kind, 'assignee', v.assignee, 'week', v.week,
               'status', v.status, 'status_by_hand', v.status_by_hand,
               'start_date', v.start_date, 'start_kind', v.start_kind, 'end_date', v.end_date, 'end_kind', v.end_kind,
               'length_m', v.length_m, 'done_m', v.done_m_shown, 'done_rk4_m', v.done_rk4_m, 'note', v.note,
               'length_km', round((v.length_m / 1000)::numeric, 3), 'done_km', round((v.done_m_shown / 1000)::numeric, 3),
               'updated_at', u.at) as j
        from public.v_boundaries as v
        join public.boundaries as b on b.city_id = v.city_id and b.bid = v.bid
        join public.cities as c on c.id = v.city_id
        cross join lateral (select greatest(
            b.api_at, b.manual_at, b.start_manual_at, b.end_manual_at, b.start_auto_at, b.end_auto_at, b.done_m_at,
            b.status_manual_at, b.status_auto_at,
            case when v.start_date <= (now() at time zone 'Asia/Riyadh')::date
                 then v.start_date::timestamp at time zone 'Asia/Riyadh' end) as at) as u
       where v.city_id = p_city
         and (p_kind is null or v.kind = p_kind)
         and (p_status is null or v.status = p_status)
         and (p_bid is null or v.bid = p_bid)
         and (p_since is null or u.at > p_since)
    ) as r
$$;

-- compute.finished: 20261105001400 그대로 + 도시마다 그날 합계 한 줄(daily_totals = GET /daily_totals 그날 행).
create or replace function public.api_compute_finished(p_run bigint, p_cities text[], p_since timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'run', (select jsonb_build_object('id', r.id, 'day', r.day, 'status', r.status, 'reason', r.reason, 'warnings', r.warnings,
                                      'finished_at', r.finished_at)
              from public.compute_runs as r where r.id = p_run),
    'cities', coalesce((select jsonb_agg(jsonb_build_object(
                          'city', c.name, 'city_id', c.id, 'day', r.day,
                          'boundaries', public.api_boundary_rows(c.id, null, null, p_since, null),
                          'daily', public.api_daily_rows(c.id, r.day, r.day),
                          'daily_totals', public.api_daily_totals_rows(c.id, r.day, r.day) -> 0) order by c.id)
                          from public.cities as c, public.compute_runs as r
                         where r.id = p_run and c.name = any (p_cities)), '[]'::jsonb))
$$;

revoke all on function public.daily_totals_core(bigint, date, date) from public, anon, authenticated;
revoke all on function public.api_daily_totals_rows(bigint, date, date) from public, anon, authenticated;
revoke all on function public.api_daily_totals(text, date, date) from public, anon, authenticated;
grant execute on function public.daily_totals_core(bigint, date, date) to service_role;
grant execute on function public.api_daily_totals_rows(bigint, date, date) to service_role;
grant execute on function public.api_daily_totals(text, date, date) to service_role;
