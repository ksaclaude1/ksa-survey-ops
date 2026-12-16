-- 169차 iWizard 작업 대기열(사용자 11-28 「원격 없이 페이지에서 DB 업로드부터 SHP까지」): 페이지 요청(iwizard_requests) →
-- 회사 랩탑 상주 실행기(ci/iwizard_agent.py, 관리자 로그인)가 한 건씩 원자적으로 선점(claim) → 단계 기록(update) → 완료/확인 필요/실패.
-- 요청한 관리자와 랩탑 로그인 관리자가 달라도 된다(관리자면 누구 요청이든 선점). status: pending → claimed → done | needs_review | failed.
-- 안전: 업로드를 시작한(stage uploading 이후) 작업은 절대 자동으로 다시 돌리지 않는다 — 선점이 끊기면(30분 소식 없음) needs_review.
-- downloading(업로드 전)에서 끊긴 것만 pending으로 되돌린다.
alter table public.iwizard_requests
  add column if not exists stage text,
  add column if not exists claim_token uuid,
  add column if not exists worker_id text,
  add column if not exists claimed_at timestamptz,
  add column if not exists updated_at timestamptz,
  add column if not exists error text;

create or replace function public.app_iwizard_claim(p_actor text, p_worker text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r public.iwizard_requests;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_worker is null or length(p_worker) not between 1 and 100 then raise exception 'bad_request'; end if;
  -- 끊긴 선점 정리(30분 소식 없음): 업로드 전이면 다시 대기, 업로드를 시작했으면 사람 확인
  update public.iwizard_requests
     set status = case when stage is null or stage = 'downloading' then 'pending' else 'needs_review' end,
         error = case when stage is null or stage = 'downloading' then error else '실행기 연락이 끊겼습니다 — iWizard 업로드 결과를 확인하세요' end,
         claim_token = case when stage is null or stage = 'downloading' then null else claim_token end,
         updated_at = now()
   where status = 'claimed' and coalesce(updated_at, claimed_at) < now() - interval '30 minutes';
  select * into r from public.iwizard_requests where status = 'pending' order by id for update skip locked limit 1;
  if not found then return null; end if;
  update public.iwizard_requests
     set status = 'claimed', stage = 'downloading', claim_token = gen_random_uuid(), worker_id = p_worker,
         claimed_at = now(), updated_at = now(), error = null
   where id = r.id returning * into r;
  return jsonb_build_object('id', r.id, 'day', r.day, 'names', to_jsonb(r.names), 'claim_token', r.claim_token);
end;
$$;

create or replace function public.app_iwizard_update(p_actor text, p_id bigint, p_token uuid, p_stage text, p_error text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_stage not in ('downloading', 'uploading', 'extracting', 'publishing', 'done', 'needs_review', 'failed') then raise exception 'bad_request'; end if;
  update public.iwizard_requests
     set stage = p_stage,
         status = case p_stage when 'done' then 'done' when 'needs_review' then 'needs_review' when 'failed' then 'failed' else 'claimed' end,
         error = case when p_stage in ('needs_review', 'failed') then left(p_error, 2000) else null end,
         updated_at = now()
   where id = p_id and claim_token = p_token and status = 'claimed';
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if; -- 선점이 아니거나(다른 실행기·끊겨 정리됨) 이미 끝남
  return '{}'::jsonb;
end;
$$;

-- 페이지: 그날 요청들(누가·누구·상태·단계·오류·시각)
create or replace function public.app_iwizard_jobs(p_actor text, p_day date)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'actor', actor, 'day', day, 'names', to_jsonb(names), 'status', status,
      'stage', stage, 'error', error, 'worker_id', worker_id, 'created_at', created_at, 'updated_at', updated_at) order by id desc)
    from public.iwizard_requests where day = p_day), '[]'::jsonb);
end;
$$;

revoke all on function public.app_iwizard_claim(text,text) from public, anon, authenticated;
revoke all on function public.app_iwizard_update(text,bigint,uuid,text,text) from public, anon, authenticated;
revoke all on function public.app_iwizard_jobs(text,date) from public, anon, authenticated;
grant execute on function public.app_iwizard_claim(text,text) to service_role;
grant execute on function public.app_iwizard_update(text,bigint,uuid,text,text) to service_role;
grant execute on function public.app_iwizard_jobs(text,date) to service_role;
