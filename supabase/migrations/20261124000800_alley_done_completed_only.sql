-- 119차(사용자 2026-11-24 「완료 연장이 차이나. 시트는 단순 완료처리된 연장을 계산하거든. 사이트도 그래야 될 거 같은데?
--   골목길은 그러기로 한 거 아니야??」):
-- 골목길(kind ≠ 'main') 바운더리의 완료 연장 = 완료면 연장 전부, 아니면 0 — 진행중·진행예정의 부분 완료(done_m·현장 조사자 RK4 몫)는
-- 도시 진행률·조사자별 진행률 어디서도 안 센다. 메인도로는 그대로(완료 = 연장 전부, 아니면 min(보이는 완료 연장, 연장), 현장 조사자는 RK4 몫).
-- 저장된 값(done_m·boundary_days)과 계산 엔진은 그대로 — 화면·KPI 합계만. 웹은 format.js cityDoneOf · reassign.js doneOf.
-- 1) app_overview([전체] 탭 도시별 done_m): 20261116000400_field_city_progress.sql 본문 + 골목 미완료 0. 바운더리별 done_m은 그대로(웹이 골목은 상태로 센다).
-- 2) api_summary(관리 사이트 진행률): 같은 규칙.
-- 3) app_progress_as_of(조사자별 진행 현황 날짜 바꾸기): 20261116000100_progress_as_of.sql 본문 + 골목은 그 날 완료 = 연장 전부, 아니면 0.
-- 119차-2(사용자 「RK4는 따로 보여 주기」): app_overview 도시 줄·api_summary에 rk4_m(RK4 조사 연장)을 따로 붙인다 — 완료 연장·진행률에는
--   안 더한다. 골목 바운더리만: 완료 = 그 바운더리 RK4(속성 RK4 없음 → 연장 − 골목, 그 밖 rk4_length_m ?? rk4_total_m, 모르면 센 done_rk4_m),
--   미완료 = 엔진이 센 done_rk4_m(현장 조사자 포함). 메인도로는 0. 웹 format.js rk4SurveyOf와 같은 규칙.

-- 20261116000400_field_city_progress.sql app_overview 본문 + 골목길 완료만.
create or replace function public.app_overview(p_actor text, p_polygons boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_last_run jsonb;
begin
  v_me := public.app_me(p_actor); -- 활성 사용자가 아니면 not_found

  v_last_run := (select jsonb_build_object('id', r.id, 'day', r.day, 'status', r.status, 'reason', r.reason,
                                           'finished_at', r.finished_at, 'requested_at', r.requested_at)
                   from public.compute_runs as r order by r.id desc limit 1);

  return jsonb_build_object(
    'me', v_me,
    'cities', coalesce(
      (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c), '[]'::jsonb),
    'deadline', coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb),
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor and not u.hidden),
      '[]'::jsonb),
    'last_run', v_last_run,
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', c.id, 'name', c.name, 'sheet_only', c.sheet_only, 'total_src', c.total_src,
          'rk4_ready', not c.sheet_only and c.network_md5 is not null, 'has_city_total', c.total_m is not null, -- 49차 리뷰 I1·I2
          'total_m', coalesce(c.total_m, s.alley_m)
                     + case when c.total_src = '시트' then 0 else s.main_m end,
          'done_m', s.done_m,
          'rk4_m', s.rk4_m, -- 119차-2: RK4 조사 연장(완료 연장과 따로)
          'counts', jsonb_build_object('진행예정', s.planned, '진행중', s.doing, '완료', s.done),
          'period_from', c.period_from, 'period_to', c.period_to,
          'last_processed_day', c.last_processed_day,
          'boundaries', s.rows) order by c.name collate "C", c.id)
        from public.cities as c
        cross join lateral (
          select coalesce(sum(b.length_m) filter (where b.kind is distinct from 'main'), 0) as alley_m,
                 coalesce(sum(b.length_m) filter (where b.kind = 'main'), 0) as main_m,
                 coalesce(sum(case when b.status = '완료' then b.length_m
                                   when b.kind is distinct from 'main' then 0 -- 119차: 골목길은 완료만
                                   else least(coalesce(b.done_m_shown, 0), b.length_m, case when b.assignee_field then coalesce(b.done_rk4_m, 0) end) end), 0) as done_m,
                 coalesce(sum(case when b.kind = 'main' then 0
                                   when b.status is distinct from '완료' then greatest(0, least(coalesce(b.done_rk4_m, 0), coalesce(b.length_m, 0)))
                                   when b.length_src = 'attr' and b.rk4_length_m is null and b.alley_length_m is not null
                                     then greatest(0, coalesce(b.length_m, 0) - b.alley_length_m)
                                   when coalesce(b.rk4_length_m, b.rk4_total_m) is not null -- least()는 null을 건너뛰므로 먼저 본다
                                     then least(coalesce(b.rk4_length_m, b.rk4_total_m), coalesce(b.length_m, 0))
                                   else greatest(0, least(coalesce(b.done_rk4_m, 0), coalesce(b.length_m, 0))) end), 0) as rk4_m,
                 count(*) filter (where b.status = '진행예정') as planned,
                 count(*) filter (where b.status = '진행중') as doing,
                 count(*) filter (where b.status = '완료') as done,
                 coalesce(jsonb_agg(jsonb_build_object(
                     'bid', b.bid, 'kind', b.kind, 'status', b.status, 'length_m', b.length_m,
                     'done_m', case when b.assignee_field and b.status <> '완료' then least(coalesce(b.done_rk4_m, 0), coalesce(b.done_m_shown, 0)) else b.done_m_shown end,
                     'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m, 'rk4_length_m', b.rk4_length_m, 'alley_length_m', b.alley_length_m, 'length_src', b.length_src)
                   || case when not p_polygons then '{}'::jsonb else jsonb_build_object(
                     -- 좌표 소수 6자리(≈0.1 m)로 — 모든 도시를 한 번에 실어 원래 자릿수(15~17)면 리야드급 3개 도시가 수 MB.
                     'polygon', coalesce((
                       select jsonb_agg((
                           select jsonb_agg(jsonb_build_array(round((pt.v ->> 0)::numeric, 6), round((pt.v ->> 1)::numeric, 6)) order by pt.n)
                             from jsonb_array_elements(ring.v) with ordinality as pt(v, n)) order by ring.n)
                         from jsonb_array_elements(b.polygon) with ordinality as ring(v, n)), '[]'::jsonb)) end
                   order by b.bid collate "C"), '[]'::jsonb) as rows
            from public.v_boundaries as b where b.city_id = c.id) as s),
      '[]'::jsonb))
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261116000400_field_city_progress.sql api_summary 본문 + 골목길 완료만(관리 사이트 진행률).
create or replace function public.api_summary(p_city text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_city public.cities;
  v_kinds jsonb;
  v_alley_total double precision;
  v_main_total double precision;
  v_done double precision;
  v_rk4 double precision;
  v_total double precision;
begin
  select * into v_city from public.cities where id = public.api_city_id(p_city);
  select coalesce(sum(v.length_m) filter (where v.kind = 'alley'), 0), coalesce(sum(v.length_m) filter (where v.kind = 'main'), 0),
         coalesce(sum(case when v.status = '완료' then v.length_m
                           when v.kind is distinct from 'main' then 0 -- 119차: 골목길은 완료만
                           else least(coalesce(v.done_m_shown, 0), v.length_m, case when v.assignee_field then coalesce(v.done_rk4_m, 0) end) end), 0),
         coalesce(sum(case when v.kind = 'main' then 0
                                   when v.status is distinct from '완료' then greatest(0, least(coalesce(v.done_rk4_m, 0), coalesce(v.length_m, 0)))
                                   when v.length_src = 'attr' and v.rk4_length_m is null and v.alley_length_m is not null
                                     then greatest(0, coalesce(v.length_m, 0) - v.alley_length_m)
                                   when coalesce(v.rk4_length_m, v.rk4_total_m) is not null -- least()는 null을 건너뛰므로 먼저 본다
                                     then least(coalesce(v.rk4_length_m, v.rk4_total_m), coalesce(v.length_m, 0))
                                   else greatest(0, least(coalesce(v.done_rk4_m, 0), coalesce(v.length_m, 0))) end), 0)
    into v_alley_total, v_main_total, v_done, v_rk4
    from public.v_boundaries as v where v.city_id = v_city.id;
  v_total := coalesce(v_city.total_m, v_alley_total)
             + case when v_city.total_m is not null and v_city.total_src = '시트' then 0 else v_main_total end;
  return jsonb_build_object(
    'city', v_city.name, 'city_id', v_city.id,
    'total_m', v_total, 'done_m', v_done, 'rk4_m', v_rk4,
    'progress_pct', case when v_total > 0 then round(least(100, v_done / v_total * 100)::numeric, 1) else 0 end,
    'counts', jsonb_build_object(
      '진행예정', (select count(*) from public.v_boundaries as v where v.city_id = v_city.id and v.status = '진행예정'),
      '진행중', (select count(*) from public.v_boundaries as v where v.city_id = v_city.id and v.status = '진행중'),
      '완료', (select count(*) from public.v_boundaries as v where v.city_id = v_city.id and v.status = '완료')),
    'last_run', (select jsonb_build_object('day', r.day, 'status', r.status, 'finished_at', r.finished_at)
                   from public.compute_runs as r order by r.id desc limit 1));
end;
$$;

-- 20261116000100_progress_as_of.sql app_progress_as_of 본문 + 골목길 완료만(권한은 그대로).
create or replace function public.app_progress_as_of(p_actor text, p_city bigint, p_day date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  if p_city is null or p_day is null then
    raise exception 'bad_request';
  end if;
  return jsonb_build_object('day', p_day, 'done', coalesce((
    select jsonb_agg(jsonb_build_object('bid', b.bid, 'done_m',
             case when public.eff_status(b) = '완료' and public.eff_end(b) <= p_day then coalesce(b.length_m, 0)
                  when s.bid is null then 0
                  when s.status = '완료' and public.eff_end(b) > p_day then 0
                  when b.kind = 'main' then least(s.done_m, coalesce(b.length_m, 0))
                  when s.status = '완료' then coalesce(b.length_m, 0) -- 119차: 골목길은 그 날 완료였으면 연장 전부, 아니면 0
                  else 0 end) order by b.bid)
      from public.boundaries as b
      left join lateral (select d.bid, d.status, d.done_m from public.boundary_days as d
                          where d.city_id = b.city_id and d.bid = b.bid and d.day <= p_day
                          order by d.day desc limit 1) as s on true
     where b.city_id = p_city), '[]'::jsonb));
end;
$$;
