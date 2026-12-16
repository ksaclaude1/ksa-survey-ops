-- 12-09(사용자 「전원 올려서 etc 병합 되거나 관리자가 etc 병합 눌러서 병합되거나 둘 중 하나일 때만 자동 내려받기」):
-- 병합 줄에 '알릴 병합' 표시(notify)를 단다 — 전원 제출로 처음 병합(etc_merge_request의 전원 검사 통과)·관리자 [다시 병합]/[오늘 마감]
-- (app_etc_merge_request)만. 한 명 다시 올림·영상조사DB 지난 날·cron 병합은 알리지 않는다. 알릴 병합이 '완료'로 끝나면 notify_at = 그 시각,
-- 업로더(v52~)는 finished_at 대신 notify_at이 바뀔 때만 자동으로 받는다.
alter table public.etc_merges
  add column if not exists notify boolean not null default false,
  add column if not exists notify_at timestamptz;

create or replace function public.etc_merge_queue(p_day date, p_force boolean, p_notify boolean)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  v_row public.etc_merges;
  v_seq bigint;
begin
  if p_day is null or p_notify is null then
    raise exception 'bad_request';
  end if;
  select * into v_row from public.etc_merges where day = p_day for update;
  if found and not p_force and v_row.status = '대기' and v_row.requested_at > now() - interval '30 minutes' then
    if p_notify then  -- 이미 기다리는 병합이 이 요청도 집는다 — 알림만 얹는다
      update public.etc_merges set notify = true where day = p_day;
    end if;
    return null;
  end if;
  insert into public.etc_merges as m (day, status, requested_at, seq, notify) values (p_day, '대기', now(), 1, p_notify)
  on conflict (day) do update set status = '대기', requested_at = now(), error = null, seq = m.seq + 1,
    notify = p_notify or (m.notify and m.status in ('대기', '병합 중'))  -- 알릴 병합이 끝나기 전에 덮인 다시 병합은 알림을 이어받는다
  returning seq into v_seq;
  return v_seq;
end; $$;

create or replace function public.etc_merge_queue(p_day date, p_force boolean)
returns bigint language sql security definer set search_path = public as $$
  select public.etc_merge_queue(p_day, p_force, false);
$$;

-- 20261209000100 그대로 + 전원 검사를 통과한 첫 병합만 알림
create or replace function public.etc_merge_request(p_day date) returns bigint language plpgsql security definer set search_path = public as $$
begin
  if p_day is null then raise exception 'bad_request'; end if;
  perform pg_advisory_xact_lock(hashtext('etc_merge_request'));
  if exists (select 1 from public.etc_merges where day = p_day and status <> '없음') then
    return public.etc_merge_queue(p_day, false, false);
  end if;
  if not public.etc_day_all_in(p_day) then return null; end if;
  return public.etc_merge_queue(p_day, false, true);
end; $$;

create or replace function public.app_etc_merge_request(p_actor text, p_day date)
returns bigint language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_day is null or p_day > (now() at time zone 'Asia/Riyadh')::date then
    raise exception 'bad_request';
  end if;
  return public.etc_merge_queue(p_day, true, true);
end; $$;

create or replace function public.etc_merge_finish(
  p_day date, p_seq bigint, p_status text, p_files int, p_size bigint, p_file_name text, p_error text
)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  if p_day is null or p_seq is null or p_status is null or p_status not in ('완료', '실패', '없음') then
    raise exception 'bad_request';
  end if;
  update public.etc_merges
     set status = p_status, files = p_files, size = p_size, file_name = p_file_name,
         error = left(p_error, 500), finished_at = now(),
         notify_at = case when p_status = '완료' and notify then now() else notify_at end,
         notify = notify and p_status <> '완료'  -- 실패면 알림을 남겨 다음 [다시 병합]·재시도가 이어받게
   where day = p_day and seq = p_seq;
  return found;
end; $$;

-- 20261129000200 그대로 + notify_at
create or replace function public.app_etc_merge_status(p_actor text, p_day date)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me jsonb;
  v_row public.etc_merges;
begin
  v_me := public.app_me(p_actor);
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
    'seq', v_row.seq, 'all_in', public.etc_day_all_in(p_day), 'notify_at', v_row.notify_at,
    'error', case when (v_me->>'is_admin')::boolean or (v_me->>'is_viewer')::boolean then v_row.error end);
end;
$$;

revoke all on function public.etc_merge_queue(date, boolean, boolean) from public, anon, authenticated;
grant execute on function public.etc_merge_queue(date, boolean, boolean) to service_role;
