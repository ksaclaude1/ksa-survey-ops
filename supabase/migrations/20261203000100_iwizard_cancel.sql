-- 180차(사용자 12-03 「취소 버튼」): iWizard 요청 취소 — 대기(pending)이거나 받는 중(claimed·downloading)일 때만.
-- 업로드를 시작한 뒤(uploading~)는 iWizard 서버 결과를 모르므로 취소 안 됨(conflict).
-- 받는 중 취소: claim_token을 지워 실행기의 다음 iwizard_update(1분마다 heartbeat, 업로드 직전 'uploading')가 409 → 실행기가 멈춘다.
-- 같은 행 잠금이라 'uploading' 기록과 취소가 겹쳐도 둘 중 하나만 된다. 관리자는 누구 요청이든, 열람자는 자기 요청만.
create or replace function public.app_iwizard_cancel(p_actor text, p_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  update public.iwizard_requests
     set status = 'cancelled', claim_token = null, error = format('%s 님이 취소', p_actor), updated_at = now()
   where id = p_id
     and (status = 'pending' or (status = 'claimed' and stage = 'downloading'))
     and (public.is_admin(p_actor) is true or actor = p_actor);
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if;
  return '{}'::jsonb;
end;
$$;
revoke all on function public.app_iwizard_cancel(text, bigint) from public, anon, authenticated;
grant execute on function public.app_iwizard_cancel(text, bigint) to service_role;
