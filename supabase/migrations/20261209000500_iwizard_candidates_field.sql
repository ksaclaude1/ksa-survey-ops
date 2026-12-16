-- 12-09(사용자 「디폴트 체크는 조사DB의 일반 조사자들만」): 20261209000300 그대로 + field = 그날 조사DB 이름 중 현장 조사자(users.is_field)
-- — 요청 창이 일반 조사자만 미리 체크한다.
create or replace function public.app_iwizard_candidates(p_actor text, p_day date)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_day is null then raise exception 'bad_request'; end if;
  return jsonb_build_object(
    'day', p_day,
    'names', coalesce((select jsonb_agg(distinct s.name order by s.name) from public.submissions s
      where s.day = p_day and s.state = '완료' and not exists (select 1 from public.users u where u.name = s.name and u.hidden)), '[]'::jsonb),
    'videos', coalesce((select jsonb_agg(distinct v.name order by v.name) from public.video_uploads v where v.day = p_day), '[]'::jsonb),
    'field', coalesce((select jsonb_agg(distinct s.name order by s.name) from public.submissions s join public.users u on u.name = s.name
      where s.day = p_day and s.state = '완료' and u.is_field and not u.hidden), '[]'::jsonb));
end;
$$;
