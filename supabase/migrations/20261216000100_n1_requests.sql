-- 12-16 N1 업로드 요청(사용자 「N1 업로드도 요청에 넣어주고」 · 「N1로그는 아마 이 컴퓨터에 생길 거야. N1로그도 실시간으로 보여주고
-- 로그를 남겨놔야 돼」 · 「N1은 자동아니야 내가 요청했을 때만」):
-- n1_requests = 요청(왓츠앱·업로더 단추)과 손 [N1 업로드] 모두 한 줄씩 — 상태·업로드명·오류·작업 중 로그(20,000자 꼬리).
-- 관리자 업로더(「이 PC에서 N1 요청 받기」 켠 PC)가 n1_claim으로 대기 요청을 가져간다. 정해진 시간에 혼자 도는 일은 없다.
-- n1_worker = 그 업로더가 마지막으로 확인한 시각(꺼져 있으면 요청이 대기로 남는다 — 답에 알리려고).
create table if not exists public.n1_requests (
  id bigserial primary key,
  day date not null,
  use_r boolean not null default true,
  status text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed', 'cancelled')),
  source text not null default 'request' check (source in ('request', 'manual')),
  requested_by text not null,
  worker text,
  upload_name text,
  error text,
  partial boolean not null default false,
  log text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.n1_requests enable row level security;
revoke all on public.n1_requests from public, anon, authenticated;

create table if not exists public.n1_worker (
  worker text primary key,
  seen_at timestamptz not null default now()
);
alter table public.n1_worker enable row level security;
revoke all on public.n1_worker from public, anon, authenticated;

create or replace function public.n1_row(r public.n1_requests, with_log boolean)
returns jsonb language sql immutable as $$
  select jsonb_build_object('id', r.id, 'day', r.day, 'use_r', r.use_r, 'status', r.status, 'source', r.source,
    'requested_by', r.requested_by, 'worker', r.worker, 'upload_name', r.upload_name, 'error', r.error, 'partial', r.partial,
    'created_at', r.created_at, 'started_at', r.started_at, 'finished_at', r.finished_at, 'updated_at', r.updated_at)
    || case when with_log then jsonb_build_object('log', r.log) else '{}'::jsonb end;
$$;
revoke all on function public.n1_row(public.n1_requests, boolean) from public, anon, authenticated;

-- 리뷰: 업로더가 꺼지거나 인터넷이 끊겨 끝을 못 알린 실행은 running으로 남아 그날 새 요청을 영영 막는다 — 업로더는 작업 중
-- 1분마다 알리므로(N1Log), 10분 넘게 소식 없는 running은 실패로 닫는다(요청·선점·손 업로드 때마다).
create or replace function public.n1_close_stale()
returns void language sql security definer set search_path = public as $$
  update public.n1_requests
     set status = 'failed', error = coalesce(error, '업로더 소식 없음(10분) — 꺼졌거나 인터넷 끊김. 다시 요청하세요'),
         finished_at = now(), updated_at = now()
   where status = 'running' and updated_at < now() - interval '10 minutes';
$$;
revoke all on function public.n1_close_stale() from public, anon, authenticated;

create or replace function public.app_n1_request(p_actor text, p_day date, p_use_r boolean default true)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  new_id bigint;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_day is null then raise exception 'bad_request'; end if;
  perform pg_advisory_xact_lock(hashtext('n1_request'));
  perform public.n1_close_stale();
  if exists (select 1 from public.n1_requests where day = p_day and status in ('pending', 'running')) then raise exception 'conflict'; end if;
  insert into public.n1_requests (day, use_r, requested_by) values (p_day, coalesce(p_use_r, true), p_actor) returning id into new_id;
  return new_id;
end;
$$;

create or replace function public.app_n1_claim(p_actor text, p_worker text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r public.n1_requests;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_worker is null or length(p_worker) not between 1 and 100 then raise exception 'bad_request'; end if;
  insert into public.n1_worker (worker, seen_at) values (p_worker, now())
  on conflict (worker) do update set seen_at = now();
  perform public.n1_close_stale();
  update public.n1_requests
     set status = 'running', worker = p_worker, started_at = now(), updated_at = now()
   where id = (select id from public.n1_requests where status = 'pending' order by id limit 1 for update skip locked)
   returning * into r;
  if r.id is null then return null; end if;
  return jsonb_build_object('id', r.id, 'day', r.day, 'use_r', r.use_r);
end;
$$;

create or replace function public.app_n1_manual(p_actor text, p_worker text, p_day date)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  new_id bigint;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_day is null or p_worker is null or length(p_worker) not between 1 and 100 then raise exception 'bad_request'; end if;
  perform public.n1_close_stale();
  -- 리뷰: 같은 날 대기 요청이 있는데 손으로 올리면, 끝난 뒤 그 요청을 가져가 한 번 더 올린다 — 손 업로드가 대신하므로 취소
  update public.n1_requests set status = 'cancelled', error = '손 [N1 업로드]가 대신함', finished_at = now(), updated_at = now()
   where day = p_day and status = 'pending';
  insert into public.n1_requests (day, status, source, requested_by, worker, started_at)
  values (p_day, 'running', 'manual', p_actor, p_worker, now()) returning id into new_id;
  return new_id;
end;
$$;

create or replace function public.app_n1_update(p_actor text, p_id bigint, p_status text, p_name text default null,
                                                p_error text default null, p_partial boolean default null, p_log text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
  w text;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_status not in ('running', 'done', 'failed') then raise exception 'bad_request'; end if;
  update public.n1_requests
     set status = p_status,
         upload_name = coalesce(left(p_name, 100), upload_name),
         error = case when p_status = 'failed' then left(p_error, 2000) else error end,
         partial = coalesce(p_partial, partial),
         log = coalesce(right(p_log, 20000), log),
         finished_at = case when p_status in ('done', 'failed') then now() else finished_at end,
         updated_at = now()
   where id = p_id and status = 'running'
   returning worker into w;
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if;
  update public.n1_worker set seen_at = now() where worker = w;
  return '{}'::jsonb;
end;
$$;

create or replace function public.app_n1_cancel(p_actor text, p_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  update public.n1_requests set status = 'cancelled', finished_at = now(), updated_at = now() where id = p_id and status = 'pending';
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if;
  return '{}'::jsonb;
end;
$$;

create or replace function public.app_n1_live(p_actor text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  perform public.n1_close_stale();
  return jsonb_build_object(
    'now', now(),
    'worker_seen', (select max(seen_at) from public.n1_worker),
    'job', (select public.n1_row(r, true) from public.n1_requests r order by id desc limit 1),
    'recent', coalesce((select jsonb_agg(public.n1_row(r, false) order by r.id desc)
                          from (select * from public.n1_requests order by id desc limit 20) r), '[]'::jsonb));
end;
$$;

create or replace function public.app_n1_log(p_actor text, p_id bigint)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  out jsonb;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  select public.n1_row(r, true) into out from public.n1_requests r where id = p_id;
  if out is null then raise exception 'not_found'; end if;
  return out;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['app_n1_request(text,date,boolean)', 'app_n1_claim(text,text)', 'app_n1_manual(text,text,date)',
                           'app_n1_update(text,bigint,text,text,text,boolean,text)', 'app_n1_cancel(text,bigint)',
                           'app_n1_live(text)', 'app_n1_log(text,bigint)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
