-- 113차(사용자 2026-11-24 「exe를 밖에서 누르면 지금처럼 올리는 화면 뜨고 어떤 게 변경되었는지 어떤 게 계산되었는지 결과만 보여줄 수 있으면 돼」):
-- 업로더 창 "오늘 계산 결과" — 그 조사자·그 날의 계산 상태·거리·실적·건드린 바운더리(상태 변화)·경고(그 이름이 든 줄만).
-- 이름은 Edge가 토큰에서 넣는다(본문에서 받지 않음). 할당량: 작은 jsonb 하나(폴리곤·링크 목록 없음), 업로더가 30초마다·최대 15분만 부른다.
create function public.app_my_day_result(p_name text, p_day date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_sub timestamptz;
  v_run public.compute_runs;
begin
  if p_name is null or p_day is null then
    raise exception 'bad_request';
  end if;
  select s.at into v_sub from public.submissions as s where s.day = p_day and s.name = p_name;
  select r.* into v_run from public.compute_runs as r where r.day = p_day order by r.requested_at desc, r.id desc limit 1;

  return jsonb_build_object(
    'day', p_day,
    'submitted_at', v_sub,
    'run', case when v_run.id is null then null else jsonb_build_object(
      'id', v_run.id, 'status', v_run.status, 'requested_at', v_run.requested_at, 'finished_at', v_run.finished_at) end,
    -- 제출 뒤에 끝난 계산이 있어야 이 결과가 방금 올린 것을 담는다(업로더는 true가 되면 그만 묻는다).
    'covers_upload', coalesce(v_sub is not null and v_run.status in ('ok', 'skipped', 'failed') and v_run.finished_at > v_sub, false),
    'km', (select jsonb_build_object('km', sum(k.km), 'source', case when bool_or(k.source = '시트') then '시트' else '자동' end)
             from public.daily_km as k where k.day = p_day and k.name = p_name having count(*) > 0),
    'done', (select jsonb_build_object('done_m', sum(d.done_m), 'main_m', sum(d.main_m), 'rk4_m', sum(d.rk4_m),
                                       'alley_m', sum(d.alley_m), 'done_boundaries', sum(d.done_boundaries))
               from public.daily_done as d where d.day = p_day and d.name = p_name having count(*) > 0),
    'boundaries', coalesce((
      select jsonb_agg(jsonb_build_object(
               'bid', c.bid, 'kind', b.kind, 'links', c.links, 'reasons', c.reasons,
               'status', coalesce(snap.status, b.status),
               -- 그 전 마지막 찍은 상태. 없으면 그날 시작했거나 시작 전 = 진행예정.
               'prev_status', coalesce(prev.status, case when b.start_date is null or b.start_date >= p_day then '진행예정' end),
               'done_m', coalesce(snap.done_m, b.done_m_shown), 'length_m', b.length_m,
               'start_date', b.start_date, 'end_date', b.end_date)
             order by c.bid collate "C")
        from (select l.city_id, l.bid, count(*)::int as links, array_agg(distinct l.reason order by l.reason) as reasons
                from public.counted_links as l
               where l.first_day = p_day and l.name = p_name and l.bid is not null
               group by l.city_id, l.bid) as c
        join public.v_boundaries as b on b.city_id = c.city_id and b.bid = c.bid
        left join public.boundary_days as snap on snap.city_id = c.city_id and snap.bid = c.bid and snap.day = p_day
        left join lateral (select d.status from public.boundary_days as d
                            where d.city_id = c.city_id and d.bid = c.bid and d.day < p_day
                            order by d.day desc limit 1) as prev on true),
      '[]'::jsonb),
    'warnings', coalesce((
      select jsonb_agg(w.v) from (
        select e.v from jsonb_array_elements_text(case when jsonb_typeof(v_run.warnings) = 'array' then v_run.warnings else '[]' end)
                          with ordinality as e(v, i)
         where strpos(e.v, p_name) > 0 order by e.i limit 20) as w),
      '[]'::jsonb));
end;
$$;

revoke all on function public.app_my_day_result(text, date) from public, anon, authenticated;
grant execute on function public.app_my_day_result(text, date) to service_role;
