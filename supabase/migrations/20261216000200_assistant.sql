-- 12-16 Claude 비서(설계 docs/superpowers/specs/2026-12-15-whatsapp-claude-design.md — 사용자 12-16 「텔레그램으로 하자」(단톡방에서
-- @·/로 부르기)로 왓츠앱 대신 텔레그램, 사용자 「사용할 수 있는 사람 체크해서 정하게 해줘」):
-- bot_users    = 쓸 수 있는 사람·텔레그램 사용자 ID(숫자, 봇에 /start 하면 알려 준다)·[명령 가능](관리자만). 웹 [설정] 「텔레그램 비서」가 통째로 저장.
-- bot_messages = 받은·보낸 글(대화 기억 24시간·20턴). chat = '{대화방}:{사람}'(단톡방에서도 사람마다 따로 기억), msg_id unique = 텔레그램이
--                같은 업데이트를 다시 보내도 한 번만.
-- bot_pending  = 확인 기다리는 명령 한 건(chat마다) — 그 사람이 "예"면 실행(10분 안). 모두 서비스 키 전용(RLS, grant 없음).
create table if not exists public.bot_users (
  name text primary key references public.users(name) on update cascade on delete cascade,
  tg_id text not null unique check (tg_id ~ '^[0-9]{3,20}$'),
  enabled boolean not null default true,
  can_command boolean not null default false
);
alter table public.bot_users enable row level security;
revoke all on public.bot_users from public, anon, authenticated;

create table if not exists public.bot_messages (
  id bigserial primary key,
  msg_id text unique,
  chat text not null,
  role text not null check (role in ('user', 'assistant')),
  text text not null,
  created_at timestamptz not null default now()
);
create index if not exists bot_messages_chat_at on public.bot_messages (chat, created_at desc);
alter table public.bot_messages enable row level security;
revoke all on public.bot_messages from public, anon, authenticated;

create table if not exists public.bot_pending (
  chat text primary key,
  tool text not null,
  args jsonb not null,
  summary text not null,
  created_at timestamptz not null default now()
);
alter table public.bot_pending enable row level security;
revoke all on public.bot_pending from public, anon, authenticated;

create or replace function public.app_bot_users_get(p_actor text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return jsonb_build_object(
    'rows', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'tg_id', tg_id, 'enabled', enabled, 'can_command', can_command) order by name)
                        from public.bot_users), '[]'::jsonb),
    'users', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'is_admin', is_admin) order by is_admin desc, name)
                         from public.users where active and not hidden and not placeholder), '[]'::jsonb));
end;
$$;

create or replace function public.app_bot_users_set(p_actor text, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r jsonb;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) > 200 then raise exception 'bad_request'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    -- 활성 아닌 사람도 저장 줄은 남길 수 있다(웹이 안 보이는 사람 줄을 그대로 다시 보낸다) — 답은 bot_user_by_tg가 활성만
    if not exists (select 1 from public.users u where u.name = r->>'name'
                     and (not coalesce((r->>'can_command')::boolean, false) or u.is_admin)) then
      raise exception 'bad_request';
    end if;
    if coalesce(r->>'tg_id', '') !~ '^[0-9]{3,20}$' then raise exception 'bad_request'; end if;
  end loop;
  if (select count(distinct r2->>'tg_id') <> count(*) or count(distinct r2->>'name') <> count(*) from jsonb_array_elements(p_rows) r2) then
    raise exception 'bad_request';
  end if;
  delete from public.bot_users where true;
  insert into public.bot_users (name, tg_id, enabled, can_command)
  select r2->>'name', r2->>'tg_id', coalesce((r2->>'enabled')::boolean, true), coalesce((r2->>'can_command')::boolean, false)
    from jsonb_array_elements(p_rows) r2;
  return public.app_bot_users_get(p_actor);
end;
$$;

-- 비서 함수(서비스 키)만: 켜져 있고 활성인 사람 → {name, is_admin, can_command(관리자일 때만 참)} | null
create or replace function public.bot_user_by_tg(p_tg text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('name', w.name, 'is_admin', u.is_admin, 'can_command', w.can_command and u.is_admin)
    from public.bot_users w join public.users u on u.name = w.name
   where w.tg_id = p_tg and w.enabled and u.active;
$$;

-- 받은 글 기록 = 중복 확인: 처음 본 메시지면 그 번호(id), 이미 본 msg_id면 null(재전송 — 처리하지 않는다)
create or replace function public.bot_seen(p_msg_id text, p_chat text, p_text text)
returns bigint language sql security definer set search_path = public as $$
  insert into public.bot_messages (msg_id, chat, role, text) values (p_msg_id, p_chat, 'user', left(coalesce(p_text, ''), 4000))
  on conflict (msg_id) do nothing returning id;
$$;

create or replace function public.bot_save(p_chat text, p_text text)
returns void language sql security definer set search_path = public as $$
  insert into public.bot_messages (chat, role, text) values (p_chat, 'assistant', left(coalesce(p_text, ''), 8000));
$$;

-- 대화 기억: 그 chat의 24시간 안 글 중 마지막 20개(지금 메시지 p_before 앞까지), 오래된 것부터
create or replace function public.bot_history(p_chat text, p_before bigint)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('role', role, 'text', text) order by id), '[]'::jsonb)
    from (select id, role, text from public.bot_messages
           where chat = p_chat and id < p_before and created_at > now() - interval '24 hours'
           order by id desc limit 20) m;
$$;

create or replace function public.bot_pending_set(p_chat text, p_tool text, p_args jsonb, p_summary text)
returns void language sql security definer set search_path = public as $$
  insert into public.bot_pending (chat, tool, args, summary) values (p_chat, p_tool, p_args, left(p_summary, 1000))
  on conflict (chat) do update set tool = excluded.tool, args = excluded.args, summary = excluded.summary, created_at = now();
$$;

-- 확인 기다리는 명령을 꺼내며 지운다(한 번만 쓰인다) — 10분 지났으면 지우기만 하고 null
create or replace function public.bot_pending_take(p_chat text)
returns jsonb language sql security definer set search_path = public as $$
  with d as (delete from public.bot_pending where chat = p_chat returning *)
  select jsonb_build_object('tool', tool, 'args', args, 'summary', summary) from d where created_at > now() - interval '10 minutes';
$$;

do $$
declare
  f text;
begin
  foreach f in array array['app_bot_users_get(text)', 'app_bot_users_set(text,jsonb)', 'bot_user_by_tg(text)', 'bot_seen(text,text,text)',
                           'bot_save(text,text)', 'bot_history(text,bigint)', 'bot_pending_set(text,text,jsonb,text)', 'bot_pending_take(text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
