-- 소유자(배준호) 한 명만 관리자를 추가·수정·해제할 수 있다(5차 A, 사용자 요청 2026-11-04). 나머지 관리자는
-- 관리자가 아닌 사람(조사자)만 추가·수정·PIN 재발급·비활성화할 수 있고 누구에게도 관리자 권한을 줄 수 없다 —
-- 어기면 'forbidden'. 소유자 행 자체는 누구도(본인 포함) 관리자 해제·비활성화할 수 없다('forbidden').
-- 소유자를 바꾸는 화면은 없다(한 명 고정). PIN은 누구나(관리자 아니어도) 자기 것만은 바꿀 수 있다(리뷰 1차 판정).
-- 사용자 추가는 만들기 전용(p_create_only) — 이미 있는 이름이면 덮어쓰지 않고 'conflict'.
-- 배포 직후 확인: select name from users where is_owner;  (배준호 한 줄)
alter table public.users add column if not exists is_owner boolean not null default false;
update public.users set is_owner = true where name = '배준호';
create unique index if not exists users_one_owner on public.users ((true)) where is_owner;
-- 운영처럼 명단이 이미 있으면 활성 관리자 소유자가 정확히 한 명이어야 한다 — 이름이 안 맞아 0명이면 아무도
-- 관리자를 못 바꾸게 되므로 여기서 마이그레이션을 멈춘다. 빈 표(테스트·새 설치)는 app_seed_users가 채운다.
do $$
begin
  if exists (select 1 from public.users)
     and (select count(*) from public.users where is_owner and is_admin and active) <> 1 then
    raise exception 'owner_missing';
  end if;
end
$$;

create or replace function public.is_owner(p_name text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  return exists (select 1 from public.users as u where u.name = p_name and u.active and u.is_owner);
end;
$$;

-- 표가 비어 있을 때 처음 채우는 경로(테스트·새 설치)도 배준호를 소유자로 — 위 update는 빈 표에선 아무것도 안 한다.
create or replace function public.app_seed_users(p_entries jsonb)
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

  insert into public.users (name, pin_entry, is_admin, is_surveyor, is_owner)
  select e.key, e.value, e.key = '배준호', true, e.key = '배준호' from jsonb_each_text(p_entries) as e
  on conflict (name) do nothing;
  get diagnostics n = row_count;
  return jsonb_build_object('inserted', n);
end;
$$;

-- me에 owner 추가 — 화면이 [사용자 관리]에서 관리자 체크·관리자 행 수정 버튼을 보일지 정한다(app_dashboard도 이걸 쓴다).
create or replace function public.app_me(p_actor text)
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
  return jsonb_build_object('name', r.name, 'is_admin', r.is_admin, 'is_surveyor', r.is_surveyor, 'owner', r.is_owner);
end;
$$;

-- 20261103000400_admin.sql 본문 + 소유자 규칙.
-- p_create_only 인자가 붙어 시그니처가 바뀐다 — 옛 6인자 함수는 지우고(겹쳐 남으면 PostgREST가 헷갈린다)
-- 새로 만든 뒤 권한을 다시 준다(파일 끝).
drop function if exists public.app_user_save(text, text, boolean, boolean, boolean, text);
create or replace function public.app_user_save(
  p_actor text, p_name text, p_is_admin boolean, p_is_surveyor boolean, p_active boolean, p_pin_entry text,
  p_create_only boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.users;
  v_other_admins int;
  v_owner boolean;
  v_exists boolean;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  v_owner := public.is_owner(p_actor);
  if not v_owner and p_is_admin then
    raise exception 'forbidden';
  end if;

  -- for update: 동시에 다른 관리자 해제 요청이 겹쳐도 "마지막 활성 관리자" 수를 잘못 세지 않게 행을 잠근다.
  select * into v_row from public.users where name = p_name for update;
  v_exists := found;
  if v_exists and p_create_only then
    raise exception 'conflict'; -- [추가]는 기존 사람을 절대 덮어쓰지 않는다
  end if;

  if v_exists then
    if v_row.is_owner and (not p_is_admin or not p_active) then
      raise exception 'forbidden';
    end if;
    if not v_owner and v_row.is_admin then
      raise exception 'forbidden';
    end if;
  end if;

  if p_name = p_actor and (not p_is_admin or not p_active) then
    raise exception 'conflict';
  end if;

  if v_exists then
    -- 방어로 남긴다(20261103000400_admin.sql 주석 참고 — 지금 구조에선 실제로 걸리지 않는다).
    if v_row.active and v_row.is_admin and (not p_is_admin or not p_active) then
      select count(*) into v_other_admins from public.users
       where name <> p_name and active and is_admin;
      if v_other_admins = 0 then
        raise exception 'conflict';
      end if;
    end if;

    update public.users set
        is_admin = p_is_admin,
        is_surveyor = p_is_surveyor,
        active = p_active,
        pin_entry = coalesce(p_pin_entry, pin_entry)
      where name = p_name;
  else
    if p_pin_entry is null then
      raise exception 'bad_request';
    end if;
    insert into public.users (name, pin_entry, is_admin, is_surveyor, active)
    values (p_name, p_pin_entry, p_is_admin, p_is_surveyor, p_active)
    on conflict (name) do nothing;
    if not found then
      raise exception 'conflict';
    end if;
  end if;

  return public.app_user_row(p_name);
end;
$$;

-- 자기 PIN은 누구나(활성 사용자면 조사자도) 바꾼다. 남의 PIN은 관리자만, 그중 관리자의 PIN은 소유자만.
create or replace function public.app_user_set_pin(p_actor text, p_name text, p_pin_entry text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_pin_entry is null then
    raise exception 'bad_request';
  end if;
  if p_name = p_actor and exists (select 1 from public.users where name = p_actor and active) then
    update public.users set pin_entry = p_pin_entry where name = p_name;
    return public.app_user_row(p_name);
  end if;
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.users where name = p_name) then
    raise exception 'not_found';
  end if;
  if not public.is_owner(p_actor) and exists (select 1 from public.users where name = p_name and is_admin) then
    raise exception 'forbidden';
  end if;

  update public.users set pin_entry = p_pin_entry where name = p_name;
  return public.app_user_row(p_name);
end;
$$;

revoke all on function public.is_owner(text) from public, anon, authenticated;
revoke all on function public.app_user_save(text, text, boolean, boolean, boolean, text, boolean) from public, anon, authenticated;
grant execute on function public.is_owner(text) to service_role;
grant execute on function public.app_user_save(text, text, boolean, boolean, boolean, text, boolean) to service_role;
