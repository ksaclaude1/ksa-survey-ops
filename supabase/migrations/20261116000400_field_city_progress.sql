-- 102차(사용자 2026-11-16 「현장 완료는 도시 진행률은 올라가면 안되고, 조사자별 진행률만 올라가야돼」):
-- 현장 조사자 바운더리(완료 전)는 도시 진행률에 RK4 몫(done_rk4_m)만 센다 — 관리자가 '진행중'을 골라 둔 것과 같은 값.
-- 조사자별 진행률(웹 reassign.js·app_progress_as_of)은 보이는 완료 연장(done_m_shown) 그대로. 웹 KPI는 format.js cityDoneOf.

-- 20261110000100_attr_length.sql app_overview 본문 + 도시 합·바운더리 done_m = 도시 값.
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
          'counts', jsonb_build_object('진행예정', s.planned, '진행중', s.doing, '완료', s.done),
          'period_from', c.period_from, 'period_to', c.period_to,
          'last_processed_day', c.last_processed_day,
          'boundaries', s.rows) order by c.name collate "C", c.id)
        from public.cities as c
        cross join lateral (
          select coalesce(sum(b.length_m) filter (where b.kind is distinct from 'main'), 0) as alley_m,
                 coalesce(sum(b.length_m) filter (where b.kind = 'main'), 0) as main_m,
                 coalesce(sum(case when b.status = '완료' then b.length_m
                                   else least(coalesce(b.done_m_shown, 0), b.length_m, case when b.assignee_field then coalesce(b.done_rk4_m, 0) end) end), 0) as done_m,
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

-- 20261105001400_api.sql api_summary 본문 + 같은 도시 값(관리 사이트 진행률).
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
  v_total double precision;
begin
  select * into v_city from public.cities where id = public.api_city_id(p_city);
  select coalesce(sum(v.length_m) filter (where v.kind = 'alley'), 0), coalesce(sum(v.length_m) filter (where v.kind = 'main'), 0),
         coalesce(sum(case when v.status = '완료' then v.length_m else least(coalesce(v.done_m_shown, 0), v.length_m, case when v.assignee_field then coalesce(v.done_rk4_m, 0) end) end), 0)
    into v_alley_total, v_main_total, v_done
    from public.v_boundaries as v where v.city_id = v_city.id;
  v_total := coalesce(v_city.total_m, v_alley_total)
             + case when v_city.total_m is not null and v_city.total_src = '시트' then 0 else v_main_total end;
  return jsonb_build_object(
    'city', v_city.name, 'city_id', v_city.id,
    'total_m', v_total, 'done_m', v_done,
    'progress_pct', case when v_total > 0 then round(least(100, v_done / v_total * 100)::numeric, 1) else 0 end,
    'counts', jsonb_build_object(
      '진행예정', (select count(*) from public.v_boundaries as v where v.city_id = v_city.id and v.status = '진행예정'),
      '진행중', (select count(*) from public.v_boundaries as v where v.city_id = v_city.id and v.status = '진행중'),
      '완료', (select count(*) from public.v_boundaries as v where v.city_id = v_city.id and v.status = '완료')),
    'last_run', (select jsonb_build_object('day', r.day, 'status', r.status, 'finished_at', r.finished_at)
                   from public.compute_runs as r order by r.id desc limit 1));
end;
$$;
