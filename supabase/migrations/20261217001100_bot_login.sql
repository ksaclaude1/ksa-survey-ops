-- 12-17(사용자 「텔레그램에서 ai agents를 claude·gpt처럼 그냥 봇 채팅방에 접속해서 대화하듯이. 봇 채팅방에는 비밀번호가 걸려있어야」):
-- 봇 1:1 대화방에서 이름·PIN(웹·업로더와 같은 것)으로 스스로 로그인 → 그 텔레그램 계정이 그 사람으로 등록된다(관리자에게 ID를 알릴 필요 없음).
-- PIN 확인·잠금(5번 틀리면 잠김)은 웹 로그인과 같은 코드(upload-session login)가 하고, 여기서는 등록만.
-- pin_seen = 로그인할 때의 pin_entry(소금 친 해시) — 관리자가 PIN을 새로 주면 다시 로그인해야 한다. null = 관리자가 웹에서 넣은 줄(예전 그대로).
alter table public.bot_users add column if not exists pin_seen text;

create or replace function public.bot_user_by_tg(p_tg text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('name', w.name, 'is_admin', u.is_admin, 'can_command', w.can_command and u.is_admin)
    from public.bot_users w join public.users u on u.name = w.name
   where w.tg_id = p_tg and w.enabled and u.active and (w.pin_seen is null or w.pin_seen = u.pin_entry);
$$;

-- PIN 확인이 끝난 뒤에만 부른다(텔레그램 함수). 관리자는 명령 가능으로 시작(웹 [설정]에서 끌 수 있다). 관리자가 꺼 둔 사람은 안 됨.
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
  insert into public.bot_users (name, tg_id, enabled, can_command, pin_seen) values (p_name, p_tg, true, u.is_admin, u.pin_entry)
  on conflict (name) do update set tg_id = excluded.tg_id, pin_seen = excluded.pin_seen; -- 새 휴대폰이면 옛 계정은 끝
  return public.bot_user_by_tg(p_tg);
end;
$$;

create or replace function public.bot_logout(p_tg text)
returns void language sql security definer set search_path = public as $$
  delete from public.bot_users where tg_id = p_tg;
$$;

-- 웹 [설정] 저장(전부 지우고 다시 넣음)이 로그인 표시(pin_seen)를 지우지 않게 — 같은 이름·같은 ID면 그대로 둔다
create or replace function public.app_bot_users_set(p_actor text, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r jsonb;
  seen jsonb;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) > 200 then raise exception 'bad_request'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    if not exists (select 1 from public.users u where u.name = r->>'name'
                     and (not coalesce((r->>'can_command')::boolean, false) or u.is_admin)) then
      raise exception 'bad_request';
    end if;
    if coalesce(r->>'tg_id', '') !~ '^[0-9]{3,20}$' then raise exception 'bad_request'; end if;
  end loop;
  if (select count(distinct r2->>'tg_id') <> count(*) or count(distinct r2->>'name') <> count(*) from jsonb_array_elements(p_rows) r2) then
    raise exception 'bad_request';
  end if;
  select coalesce(jsonb_object_agg(name || ':' || tg_id, pin_seen), '{}'::jsonb) into seen from public.bot_users where pin_seen is not null;
  delete from public.bot_users where true;
  insert into public.bot_users (name, tg_id, enabled, can_command, pin_seen)
  select r2->>'name', r2->>'tg_id', coalesce((r2->>'enabled')::boolean, true), coalesce((r2->>'can_command')::boolean, false),
         seen->>((r2->>'name') || ':' || (r2->>'tg_id'))
    from jsonb_array_elements(p_rows) r2;
  return public.app_bot_users_get(p_actor);
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_user_by_tg(text)', 'bot_login(text,text)', 'bot_logout(text)', 'app_bot_users_set(text,jsonb)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
