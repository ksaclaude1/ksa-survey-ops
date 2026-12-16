-- 사용자 명단(조사자·관리자). 예전 secret SURVEYOR_PINS를 대신한다 — 표가 비어 있으면 중개 함수가 SURVEYOR_PINS를
-- app_seed_users로 한 번 옮긴다. pin_entry는 SURVEYOR_PINS 값 그대로("salt hex:sha256 hex")라 기존 토큰이 계속 통한다.
-- 이름은 Drive 폴더 이름이 되므로 경로 안전 검사(validSegment)는 중개 함수가 하고, 여기선 길이만 막는다.
-- 중개 함수만 서비스 키로 쓴다: RLS를 켜고 정책을 두지 않으며, 함수 실행 권한은 서비스 키에만 남긴다.
create table public.users (
  name text primary key check (length(name) between 1 and 20),
  pin_entry text not null,
  is_admin boolean not null default false,
  is_surveyor boolean not null default true,
  active boolean not null default true,
  created_at timestamptz default now()
);
alter table public.users enable row level security;

-- 로그인·토큰 확인용 명단(활성만).
create function public.app_roster()
returns table (name text, pin_entry text)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query select u.name, u.pin_entry from public.users as u where u.active;
end;
$$;

-- 표가 비어 있을 때만 {"이름":"salt:hash"}를 넣는다. 배준호는 관리자, 모두 조사자.
-- 동시에 두 번 불려도 on conflict로 겹쳐 넣지 않는다.
create function public.app_seed_users(p_entries jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  n int;
begin
  if jsonb_typeof(p_entries) is distinct from 'object' then
    raise exception 'bad_request';
  end if;
  if exists (select 1 from jsonb_each(p_entries) as e where jsonb_typeof(e.value) <> 'string') then
    raise exception 'bad_request';
  end if;
  if exists (select 1 from public.users) then
    return jsonb_build_object('inserted', 0);
  end if;

  insert into public.users (name, pin_entry, is_admin, is_surveyor)
  select e.key, e.value, e.key = '배준호', true from jsonb_each_text(p_entries) as e
  on conflict (name) do nothing;
  get diagnostics n = row_count;
  return jsonb_build_object('inserted', n);
end;
$$;

-- 로그인 드롭다운·홈페이지용 이름 목록(활성 전원). collate "C" = JS 기본 정렬과 같은 순서.
create function public.app_names()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  return jsonb_build_object('names', coalesce(
    (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active), '[]'::jsonb));
end;
$$;

create function public.app_me(p_actor text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.users;
begin
  select * into r from public.users as u where u.name = p_actor and u.active;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('name', r.name, 'is_admin', r.is_admin, 'is_surveyor', r.is_surveyor);
end;
$$;

create function public.is_admin(p_name text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  return exists (select 1 from public.users as u where u.name = p_name and u.active and u.is_admin);
end;
$$;

create function public.is_surveyor(p_name text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  return exists (select 1 from public.users as u where u.name = p_name and u.active and u.is_surveyor);
end;
$$;

revoke all on function public.app_roster() from public, anon, authenticated;
revoke all on function public.app_seed_users(jsonb) from public, anon, authenticated;
revoke all on function public.app_names() from public, anon, authenticated;
revoke all on function public.app_me(text) from public, anon, authenticated;
revoke all on function public.is_admin(text) from public, anon, authenticated;
revoke all on function public.is_surveyor(text) from public, anon, authenticated;
grant execute on function public.app_roster() to service_role;
grant execute on function public.app_seed_users(jsonb) to service_role;
grant execute on function public.app_names() to service_role;
grant execute on function public.app_me(text) to service_role;
grant execute on function public.is_admin(text) to service_role;
grant execute on function public.is_surveyor(text) to service_role;
