-- 12-16(사용자 「텔레그램으로 파일 저장 요청할 때, 업로더에서 지정해 놓은 폴더에」 → 1. 요청한 사람 본인의 업로더 PC, 다른 PC는 요청 가능
-- 2. ETC 병합본·통제정보·iWizard SHP·위클리 캡처 이미지 3. 업로더 「받는 곳」 그대로, 필요하면 다른 폴더):
-- pc_jobs = 텔레그램 받기 요청 — target(그 사람 이름으로 로그인한 업로더)이 30초마다 가져가 자기 PC에 받는다(N1 요청과 같은 모양).
-- 다른 사람 PC로는 관리자만. folder = 비우면 업로더 「받는 곳」(경로 모양은 업로더가 다시 본다).
-- pc_job_files = 위클리 이미지를 PC가 가져갈 때까지만 잠깐(클라우드 저장 없음 — 끝나면 지운다). 위클리는 이미지가 다 오기 전엔 가져가지 않는다.
create table if not exists public.pc_jobs (
  id bigserial primary key,
  target text not null references public.users(name) on update cascade on delete cascade,
  kind text not null check (kind in ('etc', 'control', 'shp', 'weekly')),
  day date not null,
  folder text check (folder is null or length(folder) between 3 and 260),
  params jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed', 'cancelled')),
  requested_by text not null,
  notify_chat bigint,
  worker text,
  result text,
  error text,
  files_expected int not null default 0,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists pc_jobs_target_pending on public.pc_jobs (target, id) where status = 'pending';
alter table public.pc_jobs enable row level security;
revoke all on public.pc_jobs from public, anon, authenticated;

create table if not exists public.pc_job_files (
  job_id bigint not null references public.pc_jobs(id) on delete cascade,
  name text not null check (name ~ '^[A-Za-z0-9_.-]{1,100}$'),
  data bytea not null,
  created_at timestamptz not null default now(),
  primary key (job_id, name)
);
alter table public.pc_job_files enable row level security;
revoke all on public.pc_job_files from public, anon, authenticated;

-- 업로더가 마지막으로 가져가러 온 때(그 사람 PC가 켜져 있는지 텔레그램에 알리려고)
create table if not exists public.pc_workers (
  name text primary key references public.users(name) on update cascade on delete cascade,
  worker text not null,
  seen_at timestamptz not null default now()
);
alter table public.pc_workers enable row level security;
revoke all on public.pc_workers from public, anon, authenticated;

create or replace function public.pc_job_row(j public.pc_jobs)
returns jsonb language sql immutable as $$
  select jsonb_build_object('id', j.id, 'target', j.target, 'kind', j.kind, 'day', j.day, 'folder', j.folder, 'params', j.params,
                            'status', j.status, 'requested_by', j.requested_by, 'result', j.result, 'error', j.error,
                            'created_at', j.created_at, 'updated_at', j.updated_at);
$$;

-- 10분 넘게 소식 없는 '받는 중' = 실패(업로더가 꺼짐), 하루 넘게 '대기' = 취소(그 PC가 안 켜짐), 끝난 지 1시간 지난 이미지는 지운다
create or replace function public.pc_jobs_tidy()
returns void language sql security definer set search_path = public as $$
  update public.pc_jobs set status = 'failed', error = '업로더 소식 없음(10분) — 그 PC 업로더가 꺼졌을 수 있습니다', finished_at = now(), updated_at = now()
   where status = 'running' and updated_at < now() - interval '10 minutes';
  update public.pc_jobs set status = 'cancelled', error = '하루 동안 그 PC 업로더가 가져가지 않음', finished_at = now(), updated_at = now()
   where status = 'pending' and created_at < now() - interval '1 day';
  delete from public.pc_job_files f using public.pc_jobs j
   where f.job_id = j.id and (j.status in ('done', 'failed', 'cancelled') or f.created_at < now() - interval '1 day');
$$;

-- 요청(텔레그램 함수가 그 사람 이름으로) → {id, worker_seen}
create or replace function public.app_pc_job_request(p_actor text, p_target text, p_kind text, p_day date, p_folder text,
                                                     p_params jsonb, p_chat bigint, p_files int default 0)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  me public.users;
  v_id bigint;
begin
  select * into me from public.users where name = p_actor and active;
  if not found then raise exception 'forbidden'; end if;
  if p_target is distinct from p_actor and not me.is_admin then raise exception 'forbidden'; end if; -- 다른 PC로는 관리자만
  if not exists (select 1 from public.users where name = p_target and active) then raise exception 'bad_request'; end if;
  if p_kind not in ('etc', 'control', 'shp', 'weekly') or p_day is null or p_day > (now() at time zone 'Asia/Riyadh')::date then raise exception 'bad_request'; end if;
  if p_folder is not null and (length(p_folder) not between 3 and 260 or p_folder !~ '^[A-Za-z]:\\') then raise exception 'bad_request'; end if;
  perform public.pc_jobs_tidy();
  insert into public.pc_jobs (target, kind, day, folder, params, requested_by, notify_chat, files_expected)
  values (p_target, p_kind, p_day, nullif(p_folder, ''), coalesce(p_params, '{}'::jsonb), p_actor, p_chat, greatest(coalesce(p_files, 0), 0))
  returning pc_jobs.id into v_id;
  return jsonb_build_object('id', v_id, 'worker_seen', (select seen_at from public.pc_workers where name = p_target));
end;
$$;

-- 업로더: 내 이름으로 온 가장 오래된 대기 한 건(위클리는 이미지가 다 온 뒤) → running
create or replace function public.app_pc_job_claim(p_actor text, p_worker text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  j public.pc_jobs;
begin
  if not exists (select 1 from public.users where name = p_actor and active) then raise exception 'forbidden'; end if;
  if p_worker is null or length(p_worker) not between 1 and 100 then raise exception 'bad_request'; end if;
  insert into public.pc_workers (name, worker, seen_at) values (p_actor, p_worker, now())
  on conflict (name) do update set worker = excluded.worker, seen_at = now();
  perform public.pc_jobs_tidy();
  select * into j from public.pc_jobs
   where target = p_actor and status = 'pending'
     and (kind <> 'weekly' or (select count(*) from public.pc_job_files f where f.job_id = pc_jobs.id) >= greatest(files_expected, 1))
   order by id limit 1 for update skip locked;
  if not found then return null; end if;
  update public.pc_jobs set status = 'running', worker = p_worker, started_at = now(), updated_at = now() where id = j.id returning * into j;
  return public.pc_job_row(j);
end;
$$;

-- 업로더: 끝(done·failed) 또는 살아 있음(running). 끝나면 잠깐 둔 이미지는 지운다.
create or replace function public.app_pc_job_update(p_actor text, p_id bigint, p_status text, p_result text default null, p_error text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  if p_status not in ('running', 'done', 'failed') then raise exception 'bad_request'; end if;
  update public.pc_jobs
     set status = p_status, result = coalesce(left(p_result, 2000), result),
         error = case when p_status = 'failed' then left(p_error, 2000) else error end,
         finished_at = case when p_status in ('done', 'failed') then now() else finished_at end, updated_at = now()
   where id = p_id and target = p_actor and status = 'running';
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if;
  if p_status in ('done', 'failed') then delete from public.pc_job_files where job_id = p_id; end if;
  return '{}'::jsonb;
end;
$$;

-- 업로더: 위클리 이미지들 [{name, data(base64)}] — 그 사람 것, 받는 중일 때만
create or replace function public.app_pc_job_files(p_actor text, p_id bigint)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('name', f.name, 'data', encode(f.data, 'base64')) order by f.name), '[]'::jsonb)
    from public.pc_job_files f join public.pc_jobs j on j.id = f.job_id
   where j.id = p_id and j.target = p_actor and j.status = 'running';
$$;

-- 러너(서비스 키, weekly-shot.yml): 위클리 이미지 한 장 넣기(대기 중인 위클리 요청에만, 한 장 15MB까지)
create or replace function public.pc_job_file_put(p_job bigint, p_name text, p_data text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.pc_jobs where id = p_job and kind = 'weekly' and status = 'pending') then raise exception 'conflict'; end if;
  if length(p_data) > 20000000 then raise exception 'bad_request'; end if;
  insert into public.pc_job_files (job_id, name, data) values (p_job, p_name, decode(p_data, 'base64'))
  on conflict (job_id, name) do update set data = excluded.data, created_at = now();
end;
$$;

-- 러너가 못 찍었을 때(위클리 요청을 실패로 — 대기에 남지 않게)
create or replace function public.pc_job_fail(p_job bigint, p_error text)
returns void language sql security definer set search_path = public as $$
  update public.pc_jobs set status = 'failed', error = left(p_error, 2000), finished_at = now(), updated_at = now()
   where id = p_job and status = 'pending';
$$;

-- 텔레그램 알림(20261216000600 bot_outbox — AI 없음): 받는 중·끝·실패
create or replace function public.pc_job_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  chat bigint := public.bot_chat_for(new.requested_by, new.notify_chat);
  what text := case new.kind when 'etc' then 'ETC 병합본' when 'control' then '통제정보' when 'shp' then 'iWizard SHP' else '위클리 캡처' end;
  head text := format('%s %s · %s PC로 받기(%s번)', new.day, what, new.target, new.id);
  msg text;
begin
  if chat is null or new.status is not distinct from old.status then return new; end if;
  msg := case new.status
    when 'running' then '📥 ' || head || E'\n받는 중…'
    when 'done' then '✅ ' || head || coalesce(E'\n저장: ' || new.result, '')
    when 'failed' then '❌ ' || head || coalesce(E'\n' || new.error, '')
    when 'cancelled' then head || ' — 취소됨' || coalesce(E'\n' || new.error, '') end;
  if msg is not null then insert into public.bot_outbox(chat, text) values (chat, left(msg, 4000)); end if;
  return new;
end;
$$;
drop trigger if exists pc_job_notify on public.pc_jobs;
create trigger pc_job_notify after update on public.pc_jobs for each row execute function public.pc_job_notify();

-- 텔레그램 [받기] 고르기: 일주일 안에 업로더가 가져가러 온 사람(=그 PC가 있는 사람) — 관리자가 다른 PC로 보낼 때 목록
create or replace function public.bot_pc_people()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(w.name order by w.name), '[]'::jsonb)
    from public.pc_workers w join public.users u on u.name = w.name
   where u.active and w.seen_at > now() - interval '7 days';
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_pc_people()', 'pc_jobs_tidy()', 'app_pc_job_request(text,text,text,date,text,jsonb,bigint,int)', 'app_pc_job_claim(text,text)',
                           'app_pc_job_update(text,bigint,text,text,text)', 'app_pc_job_files(text,bigint)', 'pc_job_file_put(bigint,text,text)',
                           'pc_job_fail(bigint,text)', 'pc_job_notify()', 'pc_job_row(public.pc_jobs)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
