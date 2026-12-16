-- Plan 4 T8: cron이 compute_targets를 부르기 전에 오늘 이미 'ok' 실행이 있는지 가볍게 확인(--if-not-done).
-- 'failed'는 포함하지 않는다 — 실패한 날은 deadline이 다시 시도해야 한다(견고성 우선).
create function public.compute_day_ok(p_day date)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.compute_runs where day = p_day and status = 'ok');
$$;

revoke all on function public.compute_day_ok(date) from public, anon, authenticated;
grant execute on function public.compute_day_ok(date) to service_role;

-- 최종 리뷰 I1: GitHub Actions concurrency는 대기 실행을 1개만 두고 앞의 대기 실행을 취소한다 — 그 job이 맡은 run은
-- 'queued'로 남는다. 러너가 자기 run 뒤에 이 목록을 id 순으로 다 집어 계산한다.
create function public.compute_queued_runs()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'day', r.day, 'reason', r.reason) order by r.id), '[]'::jsonb)
    from public.compute_runs as r where r.status = 'queued';
$$;

revoke all on function public.compute_queued_runs() from public, anon, authenticated;
grant execute on function public.compute_queued_runs() to service_role;
