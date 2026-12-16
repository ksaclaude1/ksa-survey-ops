-- 11차 A(사용자 요청 2026-11-05): [전체] 탭 — 모든 도시 현황·완료율·바운더리 지도를 한 번에. 활성 사용자 누구나.
-- 새 함수 하나만(기존 함수는 다시 정의하지 않는다). 도시별 total_m·done_m은 화면 combinedKpi(web/js/lib/format.js)와 같은 규칙:
--   done_m = Σ(완료면 length_m, 아니면 min(done_m_shown, length_m)) — 메인도로 칸·골목길 모두.
--   total_m = 골목 총(cities.total_m, 없으면 골목 바운더리 length_m 합) + (total_src가 '시트'가 아니면) 메인 칸 length_m 합.
-- 계산 run(compute_runs)은 도시별이 아니라 하나라 last_run은 맨 위에 한 번(대시보드와 같은 모양), 도시마다 last_processed_day.
-- 바운더리는 지도용으로 bid·kind·status·polygon·length_m·done_m만(대시보드보다 가볍게).
-- p_polygons = false면 폴리곤을 뺀다 — 화면은 [전체]를 열 때 한 번만 폴리곤까지 받고 60초 새로고침은 가볍게(상태·연장만).
-- 헤더·관리자 대화상자용 값(me·cities(id순)·deadline·surveyors·관리자에게 sheet_id)은 app_dashboard와 같은 모양 — [전체]에서
-- dashboard를 따로 부르지 않게(첫 도시 폴리곤을 60초마다 한 번 더 받지 않게). 도시별 줄은 rows(이름순).
create function public.app_overview(p_actor text, p_polygons boolean default true)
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
                                   else least(coalesce(b.done_m_shown, 0), b.length_m) end), 0) as done_m,
                 count(*) filter (where b.status = '진행예정') as planned,
                 count(*) filter (where b.status = '진행중') as doing,
                 count(*) filter (where b.status = '완료') as done,
                 coalesce(jsonb_agg(jsonb_build_object(
                     'bid', b.bid, 'kind', b.kind, 'status', b.status, 'length_m', b.length_m, 'done_m', b.done_m_shown)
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

revoke all on function public.app_overview(text, boolean) from public, anon, authenticated;
grant execute on function public.app_overview(text, boolean) to service_role;
