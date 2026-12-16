-- Plan 4 T3: 업로드 완료·오늘 안 함 뒤 "전원 제출"이면 그날 계산 run을 하나 시작한다(dispatch는 Edge의 compute.ts).
-- 전원 = 진행중·진행예정(보이는 상태, v_boundaries.status) 바운더리가 배정된 활성 조사자. 그들 모두 그날 submissions
-- (완료/없음)가 있으면: 그날 ok·running run이 없으면 'all_done', 있으면 'late'. 대상자가 0명이거나 덜 냈으면 null
-- (대상자 없음은 17:00 deadline이 받친다).
-- 알고 받아들인 한계: 지난 날 업로드(DB 수정 다시 올리기)도 "전원"을 그날이 아니라 오늘의 배정·보이는 상태로 본다.
-- 이미 'queued'(러너가 아직 안 집음 → 집을 때 새 자료까지 읽는다)인 그날 run이 30분 안에 있으면 새로 만들지 않는다 —
-- exe의 complete 재시도·동시에 끝난 두 업로드가 run을 겹쳐 만들지 않게. 'running'은 막지 않는다(이미 Drive를 읽었을
-- 수 있어, 그 뒤 올라온 자료를 빠뜨리지 않게 한 번 더 — 같은 날 재계산은 compute_record가 멱등).
-- 30분: dispatch가 조용히 사라져 queued로 남은 run이 그날 자동 계산을 영영 막지 않게(17:00 cron도 따로 돈다).
create function public.compute_auto_start(p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reason text;
begin
  if p_day is null then
    raise exception 'bad_request';
  end if;
  -- 마지막 두 제출이 동시에 와도 검사→시작이 한 번만(나중 쪽은 앞의 queued를 본다).
  perform pg_advisory_xact_lock(hashtext('compute_auto_start'));

  if not exists (
    select 1 from public.users as u
     where u.active and u.is_surveyor
       and exists (select 1 from public.v_boundaries as b where b.assignee = u.name and b.status in ('진행중', '진행예정'))
  ) then
    return null;
  end if;

  if exists (
    select 1 from public.users as u
     where u.active and u.is_surveyor
       and exists (select 1 from public.v_boundaries as b where b.assignee = u.name and b.status in ('진행중', '진행예정'))
       and not exists (select 1 from public.submissions as s where s.day = p_day and s.name = u.name)
  ) then
    return null;
  end if;

  if exists (select 1 from public.compute_runs as r
              where r.day = p_day and r.status = 'queued' and r.requested_at > now() - interval '30 minutes') then
    return null;
  end if;

  v_reason := case when exists (select 1 from public.compute_runs as r where r.day = p_day and r.status in ('ok', 'running'))
                   then 'late' else 'all_done' end;
  return jsonb_build_object('run_id', public.compute_run_start(p_day, v_reason, null), 'reason', v_reason);
end;
$$;

revoke all on function public.compute_auto_start(date) from public, anon, authenticated;
grant execute on function public.compute_auto_start(date) to service_role;
