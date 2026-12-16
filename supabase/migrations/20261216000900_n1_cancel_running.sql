-- 12-16(사용자 「N1 지금 아예 멈췄는데 취소를 못해. 아직 iwizard 켜기 전이면 취소할 수 있게」): 취소는 '대기'만 됐다.
-- wizard_at = 업로더(v73)가 iWizard를 켜기 직전에 알린 시각. 진행 중이어도 그 전이면 취소 — 업로더는 그 알림이 409면 iWizard를 안 켜고 멈춘다.
-- 업로더 소식이 2분 넘게 없으면(1분마다 살아 있음을 보낸다 — 꺼졌거나 다시 켜짐) iWizard를 켠 뒤라도 취소(오늘 1번처럼 '진행 중'에 갇히지 않게).
alter table public.n1_requests add column if not exists wizard_at timestamptz;

drop function if exists public.app_n1_update(text, bigint, text, text, text, boolean, text);
create function public.app_n1_update(p_actor text, p_id bigint, p_status text, p_name text default null,
                                     p_error text default null, p_partial boolean default null, p_log text default null,
                                     p_wizard boolean default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
  w text;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_status not in ('running', 'done', 'failed') then raise exception 'bad_request'; end if;
  update public.n1_requests
     set status = p_status,
         upload_name = coalesce(left(p_name, 100), upload_name),
         error = case when p_status = 'failed' then left(p_error, 2000) else error end,
         partial = coalesce(p_partial, partial),
         log = coalesce(right(p_log, 20000), log),
         wizard_at = case when p_wizard then coalesce(wizard_at, now()) else wizard_at end,
         finished_at = case when p_status in ('done', 'failed') then now() else finished_at end,
         updated_at = now()
   where id = p_id and status = 'running'
   returning worker into w;
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if; -- 취소됨(또는 닫힘) — 업로더는 iWizard를 켜지 않는다
  update public.n1_worker set seen_at = now() where worker = w;
  return '{}'::jsonb;
end;
$$;
revoke all on function public.app_n1_update(text, bigint, text, text, text, boolean, text, boolean) from public, anon, authenticated;
grant execute on function public.app_n1_update(text, bigint, text, text, text, boolean, text, boolean) to service_role;

create or replace function public.app_n1_cancel(p_actor text, p_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  update public.n1_requests
     set status = 'cancelled',
         error = case when status = 'pending' then error
                      when wizard_at is null then '취소 — iWizard 켜기 전(' || p_actor || ')'
                      else '취소 — 업로더 소식 없음(' || p_actor || ')' end,
         finished_at = now(), updated_at = now()
   where id = p_id
     and (status = 'pending' or (status = 'running' and (wizard_at is null or updated_at < now() - interval '2 minutes')));
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if; -- 이미 iWizard를 켜고 일하는 중(또는 끝남)
  return '{}'::jsonb;
end;
$$;
revoke all on function public.app_n1_cancel(text, bigint) from public, anon, authenticated;
grant execute on function public.app_n1_cancel(text, bigint) to service_role;
