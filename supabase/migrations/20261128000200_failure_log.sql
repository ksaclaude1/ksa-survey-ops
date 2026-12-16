-- 170차 실패 로그(사용자 11-28 「무슨 오류 창이 뜨는지랑 iwizard 로그창에 어떤 오류가 떴는지 … 설정에 실패로그 창 … 다른 모든 종류의 오류도」):
-- iWizard 작업은 실행기가 실패 때 오류 창 글·iWizard 로그 창 끝부분을 detail로 보낸다(iwizard_update). 설정 [실패 로그]는
-- 이미 오류를 남기는 표들을 한 목록으로 모은다: iWizard 작업 · 계산(compute_runs) · ETC 병합 · 통제정보 · API 웹훅.
alter table public.iwizard_requests add column if not exists detail text;

drop function if exists public.app_iwizard_update(text, bigint, uuid, text, text);
create function public.app_iwizard_update(p_actor text, p_id bigint, p_token uuid, p_stage text, p_error text, p_detail text default null)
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
         detail = case when p_stage in ('needs_review', 'failed') then left(p_detail, 20000) else detail end,
         updated_at = now()
   where id = p_id and claim_token = p_token and status = 'claimed';
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if;
  return '{}'::jsonb;
end;
$$;
revoke all on function public.app_iwizard_update(text,bigint,uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.app_iwizard_update(text,bigint,uuid,text,text,text) to service_role;

-- 최근 p_days일 실패 — {at, source, title, message, detail} 최신 순 300개까지(관리자만)
create or replace function public.app_failure_log(p_actor text, p_days int)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  since timestamptz := now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 365)));
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return coalesce((select jsonb_agg(x order by x->>'at' desc) from (
    select to_jsonb(t) x from (
      select coalesce(updated_at, created_at) at, 'iWizard' source,
             format('#%s · %s · %s · %s', id, day, array_to_string(names, ', '), case status when 'failed' then '실패' else '확인 필요' end || coalesce(' (' || stage || ')', '')) title,
             error message, detail
        from public.iwizard_requests where status in ('failed', 'needs_review') and coalesce(updated_at, created_at) >= since
      union all
      select coalesce(finished_at, requested_at), '계산', format('%s · %s', day, coalesce(reason, '')), error, null
        from public.compute_runs where status = 'failed' and coalesce(finished_at, requested_at) >= since
      union all
      select coalesce(finished_at, requested_at), 'ETC 병합', day::text, error, null
        from public.etc_merges where status = '실패' and coalesce(finished_at, requested_at) >= since
      union all
      select coalesce(finished_at, requested_at), '통제정보', day::text, error, null
        from public.control_info_runs where status = '실패' and coalesce(finished_at, requested_at) >= since
      union all
      select at, 'API 웹훅', format('%s · HTTP %s', coalesce(event, ''), coalesce(status::text, '-')), error, null
        from public.api_webhook_log where error is not null and at >= since
    ) t order by t.at desc limit 300
  ) s), '[]'::jsonb);
end;
$$;
revoke all on function public.app_failure_log(text,int) from public, anon, authenticated;
grant execute on function public.app_failure_log(text,int) to service_role;
