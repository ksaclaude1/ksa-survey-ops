-- 112차(사용자 2026-11-24 「각자 계산은 개인이 업로드 할 때마다 바로 적용되어야 할 거 같은데」): 오늘 업로드(완료 제출)마다 그날 계산.
-- 20261111009800_no_plan_skip.sql의 compute_auto_start + 한 갈래: 전원 제출이 아니어도, 그날 마지막 계산 요청(어떤 run이든) 뒤에
-- 들어온 '완료' 제출이 있으면 'late'로 시작한다. '없음'(오늘 조사 없음)은 예전처럼 마지막 사람일 때만(데이터가 없어 계산할 것 없음).
-- 할당량(사용자 「supabase 할당량 최대한 쓰지 마」): 그날 queued run이 30분 안에 있으면 새로 안 만든다(예전 그대로) — 그 run이 돌 때
-- Drive를 읽으므로 그 사이 업로드도 함께 계산된다. 도는 중(running)에 올린 것은 그 run이 이미 Drive를 읽었을 수 있어 다음 run을 하나 세운다.
create or replace function public.compute_auto_start(p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reason text;
  v_all_done boolean;
  v_last_req timestamptz;
begin
  if p_day is null then
    raise exception 'bad_request';
  end if;
  -- 두 제출이 동시에 와도 검사→시작이 한 번만(나중 쪽은 앞의 queued를 본다).
  perform pg_advisory_xact_lock(hashtext('compute_auto_start'));

  if not exists (
    select 1 from public.users as u
     where u.active and u.is_surveyor
       and exists (select 1 from public.v_boundaries as b where b.assignee = u.name and b.status in ('진행중', '진행예정'))
       and not public.no_plan(u.name, p_day)
  ) then
    return null;
  end if;

  v_all_done := not exists (
    select 1 from public.users as u
     where u.active and u.is_surveyor
       and exists (select 1 from public.v_boundaries as b where b.assignee = u.name and b.status in ('진행중', '진행예정'))
       and not public.no_plan(u.name, p_day)
       and not exists (select 1 from public.submissions as s where s.day = p_day and s.name = u.name)
  );

  if not v_all_done then
    select max(r.requested_at) into v_last_req from public.compute_runs as r where r.day = p_day;
    if not exists (select 1 from public.submissions as s
                    where s.day = p_day and s.state = '완료' and (v_last_req is null or s.at > v_last_req)) then
      return null;
    end if;
  end if;

  if exists (select 1 from public.compute_runs as r
              where r.day = p_day and r.status = 'queued' and r.requested_at > now() - interval '30 minutes') then
    return null;
  end if;

  v_reason := case when v_all_done and not exists (select 1 from public.compute_runs as r where r.day = p_day and r.status in ('ok', 'running'))
                   then 'all_done' else 'late' end;
  return jsonb_build_object('run_id', public.compute_run_start(p_day, v_reason, null), 'reason', v_reason);
end;
$$;
