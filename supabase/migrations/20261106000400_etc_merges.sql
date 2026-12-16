-- 30차(사용자 요청 2026-11-06 "조사 완료되면 ETC도 병합해줘 … ETC 내려받기 버튼"): 하루 ETC 병합 상태.
-- 러너(ci/etc_merge.py, GitHub Actions Windows)가 그날 ETC/{날짜}_ETC/*_etc.db를 전날 병합본에 합쳐 ETC/ETC_병합/{날짜}_ETC_병합.db로
-- 올리고 여기 상태를 쓴다. 화면은 오늘 행의 status가 '완료'일 때만 [ETC 내려받기]를 켠다.
-- seq = 요청 번호: 병합 중에 새 요청(다시 올림·[다시 병합])이 오면 seq가 오르고 status가 '대기'로 돌아간다 — 그 전에 시작한 러너의
-- 끝 기록(etc_merge_finish)은 seq가 달라 상태를 덮지 않는다(새 요청은 대기 목록 etc_merge_pending으로 다시 돈다).
-- 기존 함수는 다시 정의하지 않는다.
create table public.etc_merges (
  day date primary key,
  status text not null check (status in ('대기', '병합 중', '완료', '실패', '없음')),
  files int,
  size bigint,
  file_name text,
  finished_at timestamptz,
  error text,
  requested_at timestamptz not null default now(),
  started_at timestamptz, -- 러너가 집은 시각(etc_merge_start) — 화면의 '멈춤' 판단(리뷰 m8)
  seq bigint not null default 1
);
alter table public.etc_merges enable row level security;
revoke all on public.etc_merges from public, anon, authenticated;

-- 대기로(새 요청). 이미 '대기'이고 30분 안이면 null(러너가 아직 안 집었을 뿐 — 그 러너가 지금 파일로 돈다), 아니면 새 seq.
-- 아래 두 RPC(etc_merge_request·app_etc_merge_request)가 같이 쓴다(p_force = 관리자 [다시 병합]).
create function public.etc_merge_queue(p_day date, p_force boolean)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.etc_merges;
  v_seq bigint;
begin
  if p_day is null then
    raise exception 'bad_request';
  end if;
  select * into v_row from public.etc_merges where day = p_day for update;
  if found and not p_force and v_row.status = '대기' and v_row.requested_at > now() - interval '30 minutes' then
    return null;
  end if;
  insert into public.etc_merges as m (day, status, requested_at, seq) values (p_day, '대기', now(), 1)
  on conflict (day) do update set status = '대기', requested_at = now(), error = null, seq = m.seq + 1
  returning seq into v_seq;
  return v_seq;
end;
$$;

-- Edge afterSubmission(제출·다시 올림 뒤): 그날 행이 이미 있으면(전원 제출·cron·[다시 병합]으로 한 번이라도 병합했거나 도는 중)
-- 전원 검사 없이 대기로 — 마감 cron 뒤 다시 올림도 다시 병합(리뷰 I1). 행이 없으면 배정된 조사자가 모두 냈을 때만(compute_auto_start와
-- 같은 "전원"). 아니면(또는 30분 안에 이미 대기) null — Edge는 seq가 있을 때만 dispatch한다.
create function public.etc_merge_request(p_day date)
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
  return public.etc_merge_queue(p_day, false);
end;
$$;

-- 관리자 [다시 병합] — 언제든(30분 안 대기여도) 새 seq. 미래 날은 bad_request.
create function public.app_etc_merge_request(p_actor text, p_day date)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_day is null or p_day > (now() at time zone 'Asia/Riyadh')::date then
    raise exception 'bad_request';
  end if;
  return public.etc_merge_queue(p_day, true);
end;
$$;

-- 러너 시작: '병합 중' + 지금 seq(끝 기록에 다시 낸다). 행이 없으면(cron·수동 실행) 만든다.
create function public.etc_merge_start(p_day date)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_seq bigint;
begin
  if p_day is null then
    raise exception 'bad_request';
  end if;
  insert into public.etc_merges as m (day, status, started_at) values (p_day, '병합 중', now())
  on conflict (day) do update set status = '병합 중', error = null, started_at = now()
  returning seq into v_seq;
  return v_seq;
end;
$$;

-- 러너 끝: seq가 그대로일 때만(그 사이 새 요청이 없을 때만) 기록 — 덮었으면 true.
create function public.etc_merge_finish(
  p_day date, p_seq bigint, p_status text, p_files int, p_size bigint, p_file_name text, p_error text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_day is null or p_seq is null or p_status is null or p_status not in ('완료', '실패', '없음') then
    raise exception 'bad_request';
  end if;
  update public.etc_merges
     set status = p_status, files = p_files, size = p_size, file_name = p_file_name,
         error = left(p_error, 500), finished_at = now()
   where day = p_day and seq = p_seq;
  return found;
end;
$$;

-- 러너가 Python 밖에서 죽었을 때(워크플로 failure()·cancelled() 단계, 리뷰 I2) 또는 비밀번호가 없거나 쓸 수 없을 때: '병합 중'인 행 전부 +
-- 그날(p_day) 행(없으면 만든다, '완료'·'없음'은 그대로) + p_pending이면 '대기'인 행 전부를 '실패'(p_error)로. 바꾼 행 수.
create function public.etc_merge_abort(p_day date, p_error text, p_pending boolean)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
begin
  if p_error is null or p_pending is null then
    raise exception 'bad_request';
  end if;
  if p_day is not null then
    insert into public.etc_merges (day, status) values (p_day, '대기') on conflict (day) do nothing;
  end if;
  update public.etc_merges
     set status = '실패', error = left(p_error, 500), finished_at = now()
   where status = '병합 중' or (day = p_day and status = '대기') or (p_pending and status = '대기');
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- 아직 아무 러너도 안 집은 날(오름차순) — 러너가 끝에 다 돈다(Actions concurrency가 앞 대기 실행을 취소하므로).
create function public.etc_merge_pending()
returns date[]
language sql
security definer
set search_path = public
as $$
  select coalesce(array_agg(day order by day), '{}') from public.etc_merges where status = '대기';
$$;

-- 러너 cron(--if-not-done): 그날 상태 글자(행 없으면 null).
create function public.etc_merge_day_status(p_day date)
returns text
language sql
security definer
set search_path = public
as $$
  select status from public.etc_merges where day = p_day;
$$;

-- 그날 상태 — 활성 사용자 누구나. 오류 글은 관리자에게만. 행이 없으면 status null.
create function public.app_etc_merge_status(p_actor text, p_day date)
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
    return jsonb_build_object('day', p_day, 'status', null);
  end if;
  return jsonb_build_object(
    'day', v_row.day, 'status', v_row.status, 'files', v_row.files, 'size', v_row.size, 'file_name', v_row.file_name,
    'finished_at', v_row.finished_at, 'requested_at', v_row.requested_at, 'started_at', v_row.started_at,
    'error', case when (v_me->>'is_admin')::boolean then v_row.error end);
end;
$$;

revoke all on function public.etc_merge_queue(date, boolean) from public, anon, authenticated;
revoke all on function public.etc_merge_request(date) from public, anon, authenticated;
revoke all on function public.app_etc_merge_request(text, date) from public, anon, authenticated;
revoke all on function public.etc_merge_start(date) from public, anon, authenticated;
revoke all on function public.etc_merge_finish(date, bigint, text, int, bigint, text, text) from public, anon, authenticated;
revoke all on function public.etc_merge_pending() from public, anon, authenticated;
revoke all on function public.etc_merge_abort(date, text, boolean) from public, anon, authenticated;
revoke all on function public.etc_merge_day_status(date) from public, anon, authenticated;
revoke all on function public.app_etc_merge_status(text, date) from public, anon, authenticated;
grant execute on function public.etc_merge_queue(date, boolean) to service_role;
grant execute on function public.etc_merge_request(date) to service_role;
grant execute on function public.app_etc_merge_request(text, date) to service_role;
grant execute on function public.etc_merge_start(date) to service_role;
grant execute on function public.etc_merge_finish(date, bigint, text, int, bigint, text, text) to service_role;
grant execute on function public.etc_merge_pending() to service_role;
grant execute on function public.etc_merge_abort(date, text, boolean) to service_role;
grant execute on function public.etc_merge_day_status(date) to service_role;
grant execute on function public.app_etc_merge_status(text, date) to service_role;
