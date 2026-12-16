-- 12-15(사용자 「업로더를 배준호 계정으로 로그인 했을 때만 조사DB 업로드 현황을 대시보드처럼 · iwizard 업로드 요청 버튼 · ETC 병합 요청」):
-- 업로더 관리자 현황 카드가 한 번에 받는 그날 모습 — 조사자마다 제출(상태·시각·rst 수)·영상조사DB·계획 없음, 그날 마지막 계산,
-- ETC 병합(app_etc_merge_status 그대로), iWizard 요청들(app_iwizard_jobs 그대로). 관리자만.
create or replace function public.app_admin_day(p_actor text, p_day date)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_day is null then raise exception 'bad_request'; end if;
  return jsonb_build_object(
    'day', p_day,
    'people', coalesce((
      select jsonb_agg(jsonb_build_object(
               'name', u.name, 'state', s.state, 'at', s.at, 'rst_files', s.rst_files,
               'video_at', v.at, 'no_plan', public.no_plan(u.name, p_day))
             order by (s.state is null) desc, u.name collate "C")
        from public.users as u
        left join public.submissions as s on s.day = p_day and s.name = u.name
        left join public.video_uploads as v on v.day = p_day and v.name = u.name
       where not u.hidden and ((u.active and u.is_surveyor) or s.name is not null or v.name is not null)), '[]'::jsonb),
    'compute', (select jsonb_build_object('id', r.id, 'status', r.status, 'reason', r.reason, 'requested_at', r.requested_at,
                                          'finished_at', r.finished_at, 'error', r.error)
                  from public.compute_runs as r where r.day = p_day order by r.id desc limit 1),
    'etc', public.app_etc_merge_status(p_actor, p_day),
    'iwizard', public.app_iwizard_jobs(p_actor, p_day));
end;
$$;
revoke all on function public.app_admin_day(text, date) from public, anon, authenticated;
grant execute on function public.app_admin_day(text, date) to service_role;
