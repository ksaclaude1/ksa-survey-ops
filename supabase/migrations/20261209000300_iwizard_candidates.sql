-- 12-09(사용자 「서버가 문제 있는 날 내일이나 그 다음 날 2~3일치를 한 번에 올려야 돼」): iWizard 요청 창이 지난 날도 고를 수 있게 —
-- 그날 조사DB를 낸 이름(app_iwizard_request가 받는 것과 같은 조건)·영상조사DB를 올린 이름. 열람자 이상(요청과 같음).
create or replace function public.app_iwizard_candidates(p_actor text, p_day date)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_day is null then raise exception 'bad_request'; end if;
  return jsonb_build_object(
    'day', p_day,
    'names', coalesce((select jsonb_agg(distinct s.name order by s.name) from public.submissions s
      where s.day = p_day and s.state = '완료' and not exists (select 1 from public.users u where u.name = s.name and u.hidden)), '[]'::jsonb),
    'videos', coalesce((select jsonb_agg(distinct v.name order by v.name) from public.video_uploads v where v.day = p_day), '[]'::jsonb));
end;
$$;
revoke all on function public.app_iwizard_candidates(text, date) from public, anon, authenticated;
grant execute on function public.app_iwizard_candidates(text, date) to service_role;
