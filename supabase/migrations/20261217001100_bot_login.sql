-- 12-17(사용자 「텔레그램에서 ai agents를 claude·gpt처럼 그냥 봇 채팅방에 접속해서 대화하듯이. 봇 채팅방에는 비밀번호가 걸려있어야」
--        → 「최대한 텔레그램 인증 최소한으로」):
-- 1) 웹(이미 로그인한 사람)에서 [텔레그램 연결] → 한 번 쓰는 링크(t.me/봇?start=토큰, 10분) → 텔레그램에서 [시작] 한 번 = 연결. 입력 없음.
-- 2) 링크를 못 쓰면 봇 1:1 대화방에 이름·PIN 한 줄(PIN 확인·잠금은 웹 로그인과 같은 코드, 여기서는 등록만).
-- 한 번 연결하면 /logout 하거나 관리자가 끄기 전까지 그대로(PIN을 바꿔도 다시 로그인하지 않는다).

-- 확인이 끝난 뒤에만 부른다(텔레그램 함수). 관리자는 명령 가능으로 시작(웹 [설정]에서 끌 수 있다). 관리자가 꺼 둔 사람은 안 됨.
create or replace function public.bot_login(p_name text, p_tg text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  u public.users;
begin
  if coalesce(p_tg, '') !~ '^[0-9]{3,20}$' then raise exception 'bad_request'; end if;
  select * into u from public.users where name = p_name and active;
  if not found then raise exception 'forbidden'; end if;
  if exists (select 1 from public.bot_users where name = p_name and not enabled) then raise exception 'disabled'; end if;
  delete from public.bot_users where tg_id = p_tg and name <> p_name; -- 이 텔레그램 계정에 다른 사람이 로그인돼 있었으면 그 사람은 로그아웃
  insert into public.bot_users (name, tg_id, enabled, can_command) values (p_name, p_tg, true, u.is_admin)
  on conflict (name) do update set tg_id = excluded.tg_id; -- 새 휴대폰이면 옛 계정은 끝
  return public.bot_user_by_tg(p_tg);
end;
$$;

create or replace function public.bot_logout(p_tg text)
returns void language sql security definer set search_path = public as $$
  delete from public.bot_users where tg_id = p_tg;
$$;

-- 연결 링크 토큰: 사람마다 하나(새로 누르면 앞 것은 끝), 10분, 한 번 쓰면 지움. 토큰은 함수가 만든다(32자 이상 무작위).
create table if not exists public.bot_link_tokens (
  name text primary key references public.users(name) on update cascade on delete cascade,
  token text not null unique,
  created_at timestamptz not null default now()
);
alter table public.bot_link_tokens enable row level security;
revoke all on public.bot_link_tokens from public, anon, authenticated;

create or replace function public.app_bot_link(p_actor text, p_token text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if coalesce(p_token, '') !~ '^[A-Za-z0-9_-]{32,64}$' then raise exception 'bad_request'; end if;
  if not exists (select 1 from public.users where name = p_actor and active) then raise exception 'forbidden'; end if;
  insert into public.bot_link_tokens (name, token) values (p_actor, p_token)
  on conflict (name) do update set token = excluded.token, created_at = now();
end;
$$;

-- 텔레그램 /start 토큰 → 연결된 사람(bot_user_by_tg) | null(없거나 10분 지남). 'disabled'는 bot_login이 던진다.
create or replace function public.bot_link_claim(p_token text, p_tg text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  who text;
  made timestamptz;
begin
  delete from public.bot_link_tokens where token = p_token returning name, created_at into who, made;
  if who is null or made < now() - interval '10 minutes' then return null; end if;
  if not exists (select 1 from public.users where name = who and active) then return null; end if;
  return public.bot_login(who, p_tg);
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_login(text,text)', 'bot_logout(text)', 'app_bot_link(text,text)', 'bot_link_claim(text,text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
