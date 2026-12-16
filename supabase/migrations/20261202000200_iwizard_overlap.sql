-- 178차(사용자 2026-12-02 「iwizard 업로드 할 때 같은 날에 현장조사, 영상 조사에 같은 이름이 있으면 그 etc랑 링크는 합쳐서 업로드」):
-- 실행기가 선점한 작업에서 조사DB(names)와 영상조사DB(videos)에 둘 다 있는 이름 — 중개 함수가 이 이름들의 etc.db 병합을 러너에 맡긴다.
-- 선점한 실행기(claim_token)만, 관리자만. 되돌리기: drop function public.app_iwizard_overlap(text, bigint, uuid);
create or replace function public.app_iwizard_overlap(p_actor text, p_id bigint, p_token uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  r public.iwizard_requests;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  select * into r from public.iwizard_requests where id = p_id and claim_token = p_token and status = 'claimed';
  if not found then raise exception 'conflict'; end if;
  return jsonb_build_object('day', r.day, 'names', coalesce(
    (select to_jsonb(array_agg(n order by n)) from unnest(r.names) as n where n = any(r.videos)), '[]'::jsonb));
end;
$$;
revoke all on function public.app_iwizard_overlap(text, bigint, uuid) from public, anon, authenticated;
grant execute on function public.app_iwizard_overlap(text, bigint, uuid) to service_role;
