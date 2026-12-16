-- 사용자 관리(명단·PIN 재발급·역할/활성) + 설정(마감 시각). 관리자만. 삭제 없음(active=false로 비활성화만).
-- app_user_row는 app_users 목록의 한 항목과 같은 모양을 app_user_save/app_user_set_pin이 공유해 돌려준다
-- — edits.sql의 app_boundary_row와 같은 패턴(화면이 바뀐 행 하나만 갈아 끼운다).
create function public.app_user_row(p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  return (
    select jsonb_build_object('name', u.name, 'is_admin', u.is_admin, 'is_surveyor', u.is_surveyor, 'active', u.active)
      from public.users as u where u.name = p_name
  );
end;
$$;

-- 명단 전체(비활성 포함 — 관리자가 되살리려면 봐야 하니까). pin_entry는 절대 내보내지 않는다.
create function public.app_users(p_actor text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;

  return jsonb_build_object('users', coalesce(
    (select jsonb_agg(jsonb_build_object(
        'name', u.name, 'is_admin', u.is_admin, 'is_surveyor', u.is_surveyor, 'active', u.active)
        order by u.name collate "C")
       from public.users as u),
    '[]'::jsonb));
end;
$$;

-- 새 사용자 등록(p_pin_entry 필수) 또는 기존 사용자 역할·활성 수정(p_pin_entry를 주면 PIN도 같이 바꾼다 — PIN
-- 항목이 바뀌므로 그 사람의 기존 토큰은 끝난다, 의도된 동작). 자기 자신의 관리자 해제·비활성화, 마지막 활성
-- 관리자의 관리자 해제·비활성화는 둘 다 'conflict'. 삭제 없음.
create function public.app_user_save(
  p_actor text, p_name text, p_is_admin boolean, p_is_surveyor boolean, p_active boolean, p_pin_entry text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.users;
  v_other_admins int;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_name = p_actor and (not p_is_admin or not p_active) then
    raise exception 'conflict';
  end if;

  -- for update: 동시에 다른 관리자 해제 요청이 겹쳐도 "마지막 활성 관리자" 수를 잘못 세지 않게 행을 잠근다.
  select * into v_row from public.users where name = p_name for update;

  if found then
    -- 지금 구조에선 이 안쪽 if가 실제로 걸리지 않는다: 자기 자신 쪽은 위 self 규칙이 조건 없이 먼저 막고, 남을
    -- 대상으로 할 때는 p_actor 자신이 항상 "다른 활성 관리자" 하나로 잡혀(부르려면 자기도 활성 관리자여야 하니)
    -- count가 0이 될 수 없다 — 위 두 전제 중 하나가 나중에 느슨해져도 안전하게 방어로 남긴다.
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
    -- on conflict do nothing + found 확인: 위 select에서는 없었지만 그 사이 동시 요청이 같은 새 이름을 먼저
    -- 넣었으면, 원문 그대로의 unique_violation(db.ts CODES에 없는 메시지)이 500으로 새는 대신 'conflict'로
    -- 끝낸다 — app_seed_users(20261103000100_users.sql)의 on conflict 패턴과 같다.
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

-- PIN만 재발급. 역할·활성은 바꾸지 않는다. 그 사람의 기존 토큰은 끝난다(의도된 동작, 화면에서 안내).
create function public.app_user_set_pin(p_actor text, p_name text, p_pin_entry text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_pin_entry is null then
    raise exception 'bad_request';
  end if;
  if not exists (select 1 from public.users where name = p_name) then
    raise exception 'not_found';
  end if;

  update public.users set pin_entry = p_pin_entry where name = p_name;
  return public.app_user_row(p_name);
end;
$$;

-- 설정 쓰기. 키는 deadline만, 값은 "HH:MM"(00:00~23:59) 문자열만 — TS가 먼저 보지만, RPC를 직접 불러도 같은
-- 규칙을 지키게 SQL에서도 다시 본다(app_set_dates의 p_which 검사와 같은 이중 방어).
create function public.app_settings_set(p_actor text, p_key text, p_value jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_key is distinct from 'deadline' then
    raise exception 'bad_request';
  end if;
  if jsonb_typeof(p_value) is distinct from 'string'
     or (p_value #>> '{}') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception 'bad_request';
  end if;

  update public.settings set value = p_value where key = p_key;
  return jsonb_build_object('key', p_key, 'value', p_value);
end;
$$;

revoke all on function public.app_user_row(text) from public, anon, authenticated;
revoke all on function public.app_users(text) from public, anon, authenticated;
revoke all on function public.app_user_save(text, text, boolean, boolean, boolean, text) from public, anon, authenticated;
revoke all on function public.app_user_set_pin(text, text, text) from public, anon, authenticated;
revoke all on function public.app_settings_set(text, text, jsonb) from public, anon, authenticated;
grant execute on function public.app_user_row(text) to service_role;
grant execute on function public.app_users(text) to service_role;
grant execute on function public.app_user_save(text, text, boolean, boolean, boolean, text) to service_role;
grant execute on function public.app_user_set_pin(text, text, text) to service_role;
grant execute on function public.app_settings_set(text, text, jsonb) to service_role;
