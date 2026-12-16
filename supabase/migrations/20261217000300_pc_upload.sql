-- 12-16(사용자 「텔레그램으로 조사db 업로드도 되게 해줘. 본인 컴퓨터에서만」): pc_jobs kind 'upload' — 요청한 사람 본인 업로더가
-- 그날(14일 안) [조사DB 올리기]를 한다. 다른 사람 PC로는 관리자도 안 된다. 20261217000100 app_pc_job_request·pc_job_notify 그대로 + upload.
alter table public.pc_jobs drop constraint if exists pc_jobs_kind_check;
alter table public.pc_jobs add constraint pc_jobs_kind_check check (kind in ('etc', 'control', 'shp', 'weekly', 'upload'));

create or replace function public.app_pc_job_request(p_actor text, p_target text, p_kind text, p_day date, p_folder text,
                                                     p_params jsonb, p_chat bigint, p_files int default 0)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  me public.users;
  v_id bigint;
  today date := (now() at time zone 'Asia/Riyadh')::date;
begin
  select * into me from public.users where name = p_actor and active;
  if not found then raise exception 'forbidden'; end if;
  if p_target is distinct from p_actor and (not me.is_admin or p_kind = 'upload') then raise exception 'forbidden'; end if; -- 올리기는 본인 PC만
  if not exists (select 1 from public.users where name = p_target and active) then raise exception 'bad_request'; end if;
  if p_kind not in ('etc', 'control', 'shp', 'weekly', 'upload') or p_day is null or p_day > today then raise exception 'bad_request'; end if;
  if p_kind = 'upload' and (p_day < today - 14 or p_folder is not null) then raise exception 'bad_request'; end if; -- 업로더 [조사 날짜]와 같은 14일
  if p_folder is not null and (length(p_folder) not between 3 and 260 or p_folder !~ '^[A-Za-z]:\\') then raise exception 'bad_request'; end if;
  perform public.pc_jobs_tidy();
  if p_kind = 'upload' and exists (select 1 from public.pc_jobs where target = p_target and kind = 'upload' and day = p_day and status in ('pending', 'running')) then
    raise exception 'conflict'; -- 같은 날 올리기가 이미 대기·진행 중
  end if;
  insert into public.pc_jobs (target, kind, day, folder, params, requested_by, notify_chat, files_expected)
  values (p_target, p_kind, p_day, nullif(p_folder, ''), coalesce(p_params, '{}'::jsonb), p_actor, p_chat, greatest(coalesce(p_files, 0), 0))
  returning pc_jobs.id into v_id;
  return jsonb_build_object('id', v_id, 'worker_seen', (select seen_at from public.pc_workers where name = p_target));
end;
$$;

create or replace function public.pc_job_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  chat bigint := public.bot_chat_for(new.requested_by, new.notify_chat);
  what text := case new.kind when 'etc' then 'ETC 병합본' when 'control' then '통제정보' when 'shp' then 'iWizard SHP'
                             when 'weekly' then '위클리 캡처' else '조사DB' end;
  head text := case when new.kind = 'upload' then format('%s 조사DB 올리기 · %s PC(%s번)', new.day, new.target, new.id)
                    else format('%s %s · %s PC로 받기(%s번)', new.day, what, new.target, new.id) end;
  msg text;
begin
  if chat is null or new.status is not distinct from old.status then return new; end if;
  msg := case new.status
    when 'running' then '📥 ' || head || case when new.kind = 'upload' then E'\n올리는 중…' else E'\n받는 중…' end
    when 'done' then '✅ ' || head || coalesce(E'\n' || case when new.kind = 'upload' then '' else '저장: ' end || new.result, '')
    when 'failed' then '❌ ' || head || coalesce(E'\n' || new.error, '')
    when 'cancelled' then head || ' — 취소됨' || coalesce(E'\n' || new.error, '') end;
  if msg is not null then insert into public.bot_outbox(chat, text) values (chat, left(msg, 4000)); end if;
  return new;
end;
$$;
revoke all on function public.app_pc_job_request(text, text, text, date, text, jsonb, bigint, int) from public, anon, authenticated;
grant execute on function public.app_pc_job_request(text, text, text, date, text, jsonb, bigint, int) to service_role;
revoke all on function public.pc_job_notify() from public, anon, authenticated;
grant execute on function public.pc_job_notify() to service_role;
