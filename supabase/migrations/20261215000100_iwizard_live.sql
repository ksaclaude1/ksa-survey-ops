-- 12-15(사용자 「업로더에 iwizard 로그를 실시간으로 그대로 보여지게 해줘」 · 요청 26번은 실행기가 안 가져갔는데 서버에서 알 길이 없었다):
-- 1) live_log = 실행기가 작업 중 몇 초마다 보내는 iWizard 로그 창 + 실행기 로그 끝부분(iwizard_update p_log)
-- 2) iwizard_agents = 실행기가 살아 있는지(마지막 확인 시각·지금 하는 일·판) — 요청을 기다리는 동안에도 iwizard_ping으로
-- 3) app_iwizard_live = 업로더 [iWizard 실시간 로그] 창이 몇 초마다 묻는 것: 가장 최근 실행기 + 가장 최근 요청(로그 포함)
alter table public.iwizard_requests add column if not exists live_log text;

create table if not exists public.iwizard_agents (
  worker_id text primary key,
  seen_at timestamptz not null default now(),
  state text,
  version int
);
alter table public.iwizard_agents enable row level security;
revoke all on public.iwizard_agents from public, anon, authenticated;

create or replace function public.app_iwizard_ping(p_actor text, p_worker text, p_state text, p_version int)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_worker is null or length(p_worker) not between 1 and 100 then raise exception 'bad_request'; end if;
  insert into public.iwizard_agents as a (worker_id, seen_at, state, version)
  values (p_worker, now(), left(p_state, 500), p_version)
  on conflict (worker_id) do update set seen_at = now(), state = excluded.state, version = excluded.version;
  return '{}'::jsonb;
end;
$$;
revoke all on function public.app_iwizard_ping(text,text,text,int) from public, anon, authenticated;
grant execute on function public.app_iwizard_ping(text,text,text,int) to service_role;

-- 20261128000200 app_iwizard_update + p_log(작업 중 로그 — 단계와 상관없이 마지막 것으로 바꾼다) · 그 실행기 seen_at도
drop function if exists public.app_iwizard_update(text, bigint, uuid, text, text, text);
create function public.app_iwizard_update(p_actor text, p_id bigint, p_token uuid, p_stage text, p_error text,
                                          p_detail text default null, p_log text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
  w text;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_stage not in ('downloading', 'uploading', 'extracting', 'publishing', 'done', 'needs_review', 'failed') then raise exception 'bad_request'; end if;
  update public.iwizard_requests
     set stage = p_stage,
         status = case p_stage when 'done' then 'done' when 'needs_review' then 'needs_review' when 'failed' then 'failed' else 'claimed' end,
         error = case when p_stage in ('needs_review', 'failed') then left(p_error, 2000) else null end,
         detail = case when p_stage in ('needs_review', 'failed') then left(p_detail, 20000) else detail end,
         live_log = coalesce(left(p_log, 20000), live_log),
         updated_at = now()
   where id = p_id and claim_token = p_token and status = 'claimed'
   returning worker_id into w;
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if;
  update public.iwizard_agents set seen_at = now() where worker_id = w;
  return '{}'::jsonb;
end;
$$;
revoke all on function public.app_iwizard_update(text,bigint,uuid,text,text,text,text) from public, anon, authenticated;
grant execute on function public.app_iwizard_update(text,bigint,uuid,text,text,text,text) to service_role;

create or replace function public.app_iwizard_live(p_actor text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return jsonb_build_object(
    'now', now(),
    'agent', (select jsonb_build_object('worker_id', worker_id, 'seen_at', seen_at, 'state', state, 'version', version)
                from public.iwizard_agents order by seen_at desc limit 1),
    'job', (select jsonb_build_object('id', id, 'day', day, 'names', to_jsonb(names), 'videos', to_jsonb(videos), 'status', status,
                                      'stage', stage, 'error', error, 'created_at', created_at, 'updated_at', updated_at,
                                      'log', live_log, 'detail', detail)
              from public.iwizard_requests order by id desc limit 1));
end;
$$;
revoke all on function public.app_iwizard_live(text) from public, anon, authenticated;
grant execute on function public.app_iwizard_live(text) to service_role;
