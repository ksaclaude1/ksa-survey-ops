-- 94차(사용자 2026-11-11 "오늘 제출에서 당일 계획이 없는 조사자들은 자동으로 조사 없음으로 들어가게 해서 조사 db 업로드 완료 카운터에
-- 안 들어가게"): 투입 계획표(work_schedule, 76차)에 이름이 있는데 그날 칸이 없는 조사자 = 그날 '계획 없음' → [오늘 조사 없음]을
-- 누른 것과 같게 본다. submissions에 행을 쓰지 않고(계획표를 나중에 고쳐도 따라가게) "전원 제출" 판정에서만 뺀다.
-- 계획표에 이름이 아예 없는 사람은 예전 그대로(누가 투입인지 모르니 기다린다 — 이름이 틀려 조용히 빠지는 일이 없게).
-- 도시와 무관하게 사람·날로 본다(submissions·전원 판정이 도시 구분 없이 사람 단위라서): 어느 도시든 그날 칸이 있으면 계획 있음.
-- compute_auto_start(20261105000300)·etc_merge_request(20261106000400)는 그 정의 그대로 + 전원 대상에서 계획 없음을 뺀 것.

create function public.no_plan(p_name text, p_day date)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.work_schedule as w where w.name = p_name)
     and not exists (select 1 from public.work_schedule as w where w.name = p_name and w.day = p_day);
$$;

-- 화면: 그날 계획 없는 활성 조사자 이름(숨김 제외, 이름순). 활성 사용자 누구나.
create function public.app_no_plan(p_actor text, p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  if p_day is null then
    raise exception 'bad_request';
  end if;
  return coalesce((select jsonb_agg(u.name order by u.name collate "C") from public.users as u
                    where u.active and u.is_surveyor and not u.hidden and public.no_plan(u.name, p_day)), '[]'::jsonb);
end;
$$;

create or replace function public.compute_auto_start(p_day date)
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
       and not public.no_plan(u.name, p_day)
  ) then
    return null;
  end if;

  if exists (
    select 1 from public.users as u
     where u.active and u.is_surveyor
       and exists (select 1 from public.v_boundaries as b where b.assignee = u.name and b.status in ('진행중', '진행예정'))
       and not public.no_plan(u.name, p_day)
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

create or replace function public.etc_merge_request(p_day date)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_day is null then
    raise exception 'bad_request';
  end if;
  perform pg_advisory_xact_lock(hashtext('etc_merge_request'));
  if exists (select 1 from public.etc_merges where day = p_day) then
    return public.etc_merge_queue(p_day, false);
  end if;
  if not exists (
    select 1 from public.users as u
     where u.active and u.is_surveyor
       and exists (select 1 from public.v_boundaries as b where b.assignee = u.name and b.status in ('진행중', '진행예정'))
       and not public.no_plan(u.name, p_day)
  ) then
    return null;
  end if;
  if exists (
    select 1 from public.users as u
     where u.active and u.is_surveyor
       and exists (select 1 from public.v_boundaries as b where b.assignee = u.name and b.status in ('진행중', '진행예정'))
       and not public.no_plan(u.name, p_day)
       and not exists (select 1 from public.submissions as s where s.day = p_day and s.name = u.name)
  ) then
    return null;
  end if;
  return public.etc_merge_queue(p_day, false);
end;
$$;

revoke all on function public.no_plan(text, date) from public, anon, authenticated;
revoke all on function public.app_no_plan(text, date) from public, anon, authenticated;
grant execute on function public.no_plan(text, date) to service_role;
grant execute on function public.app_no_plan(text, date) to service_role;
