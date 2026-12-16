-- 128차 영상조사 뒤(etc·link만 올리는 날): 진행중·진행예정 바운더리를 가진 조사자가 아무도 없으면 「전원」 = 활성 조사자 전부
-- (그날 계획 없음 빼고). 전원이 제출(업로드·없음)하면 병합한다 — 올릴 때마다 돌리지 않는다(Actions Windows 시간, 사용자 승인 11-25).
-- 바운더리가 진행 중인 사람이 있는 평소 날은 예전 규칙 그대로. app_etc_merge_status에 all_in(관리자 PC 업로더 자동 받기)을 더한다.

create or replace function public.etc_day_all_in(p_day date)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  with surveyors as (
    select u.name,
           exists (select 1 from public.v_boundaries as b where b.assignee = u.name and b.status in ('진행중', '진행예정')) as busy
      from public.users as u
     where u.active and u.is_surveyor and not public.no_plan(u.name, p_day)
  ), expected as (
    select name from surveyors where busy or not exists (select 1 from surveyors where busy)
  )
  select exists (select 1 from expected)
     and not exists (select 1 from expected as e
                      where not exists (select 1 from public.submissions as s where s.day = p_day and s.name = e.name));
$$;
revoke all on function public.etc_day_all_in(date) from public, anon, authenticated;
grant execute on function public.etc_day_all_in(date) to service_role;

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
  if not public.etc_day_all_in(p_day) then
    return null;
  end if;
  return public.etc_merge_queue(p_day, false);
end;
$$;

create or replace function public.app_etc_merge_status(p_actor text, p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_row public.etc_merges;
begin
  v_me := public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  if p_day is null then
    raise exception 'bad_request';
  end if;
  select * into v_row from public.etc_merges where day = p_day;
  if not found then
    return jsonb_build_object('day', p_day, 'status', null, 'all_in', public.etc_day_all_in(p_day));
  end if;
  return jsonb_build_object(
    'day', v_row.day, 'status', v_row.status, 'files', v_row.files, 'size', v_row.size, 'file_name', v_row.file_name,
    'finished_at', v_row.finished_at, 'requested_at', v_row.requested_at, 'started_at', v_row.started_at,
    'seq', v_row.seq, 'all_in', public.etc_day_all_in(p_day),
    'error', case when (v_me->>'is_admin')::boolean then v_row.error end);
end;
$$;
