-- 171차 열람자(사용자 11-29 「권한을 관리자, 조사자 중간에 하나 … 수정은 못하는데 데이터나 기능을 조사자보다 더 많이」):
-- users.is_viewer. 열람자 = 모든 도시·조사자 현황 보기 + 내려받기(조사DB·ETC·공사정보·통제정보·조사 SHP·txt·진행예정) + iWizard 업로드 요청.
-- 고치기(배분·상태·설정·사용자·계산)는 관리자 그대로. is_viewer(p) = 활성 + (관리자 또는 열람자) — 관리자는 열람자 권한을 다 가진다.
-- 관리자에게 is_viewer를 켜 두지 않는다(관리자로 바꾸면 끈다). 조사자와 같이 켤 수 있다(조사자 + 열람자).
alter table public.users add column if not exists is_viewer boolean not null default false;

create or replace function public.is_viewer(p_name text)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.users as u where u.name = p_name and u.active and (u.is_admin or u.is_viewer));
$$;
revoke all on function public.is_viewer(text) from public, anon, authenticated;
grant execute on function public.is_viewer(text) to service_role;

-- 20261107000200 app_me + is_viewer(관리자가 아닌 열람자만 true — 화면은 is_admin || is_viewer로 연다)
create or replace function public.app_me(p_actor text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r public.users;
begin
  select * into r from public.users as u where u.name = p_actor and u.active;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('name', r.name, 'is_admin', r.is_admin, 'is_surveyor', r.is_surveyor, 'owner', r.is_owner,
                            'is_field', r.is_surveyor and r.is_field, 'is_viewer', r.is_viewer and not r.is_admin);
end;
$$;

-- 20261107000200 app_user_row + is_viewer
create or replace function public.app_user_row(p_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  return (
    select jsonb_build_object('name', u.name, 'is_admin', u.is_admin, 'is_surveyor', u.is_surveyor, 'active', u.active,
                              'is_field', u.is_field, 'is_viewer', u.is_viewer and not u.is_admin)
      from public.users as u where u.name = p_name
  );
end;
$$;

-- 20261107000200 app_users + is_viewer
create or replace function public.app_users(p_actor text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  return jsonb_build_object('users', coalesce(
    (select jsonb_agg(jsonb_build_object(
        'name', u.name, 'is_admin', u.is_admin, 'is_surveyor', u.is_surveyor, 'active', u.active, 'is_field', u.is_field,
        'is_viewer', u.is_viewer and not u.is_admin)
        order by u.name collate "C")
       from public.users as u where not u.hidden),
    '[]'::jsonb));
end;
$$;

-- 20261107000200 app_user_save 본문 + p_is_viewer(null = 그대로, 새 사람은 false). 관리자면 열람자는 끈다(관리자가 이미 다 가짐).
-- 인자가 하나 늘어 옛 8인자 함수는 지운다 — 기본값이 있어 옛 Edge 호출(8개 이름 인자)도 그대로 맞는다.
drop function if exists public.app_user_save(text, text, boolean, boolean, boolean, text, boolean, boolean);
create function public.app_user_save(
  p_actor text, p_name text, p_is_admin boolean, p_is_surveyor boolean, p_active boolean, p_pin_entry text,
  p_create_only boolean, p_is_field boolean default null, p_is_viewer boolean default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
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
  if p_is_field and not p_is_surveyor then
    raise exception 'bad_request';
  end if;

  select * into v_row from public.users where name = p_name for update;
  v_exists := found;
  if v_exists and p_create_only and v_row.hidden then
    raise exception 'bad_request';
  end if;
  if v_exists and p_create_only then
    raise exception 'conflict';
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
        is_field = p_is_surveyor and coalesce(p_is_field, is_field),
        is_viewer = not p_is_admin and coalesce(p_is_viewer, is_viewer),
        active = p_active,
        pin_entry = coalesce(p_pin_entry, pin_entry)
      where name = p_name;
  else
    if p_pin_entry is null then
      raise exception 'bad_request';
    end if;
    insert into public.users (name, pin_entry, is_admin, is_surveyor, active, is_field, is_viewer)
    values (p_name, p_pin_entry, p_is_admin, p_is_surveyor, p_active, p_is_surveyor and coalesce(p_is_field, false),
            not p_is_admin and coalesce(p_is_viewer, false))
    on conflict (name) do nothing;
    if not found then
      raise exception 'conflict';
    end if;
  end if;

  return public.app_user_row(p_name);
end;
$$;
revoke all on function public.app_user_save(text, text, boolean, boolean, boolean, text, boolean, boolean, boolean) from public, anon, authenticated;
grant execute on function public.app_user_save(text, text, boolean, boolean, boolean, text, boolean, boolean, boolean) to service_role;

-- 20261127000100 app_iwizard_request — 열람자도 요청
create or replace function public.app_iwizard_request(p_actor text, p_day date, p_names text[])
returns bigint language plpgsql security definer set search_path = public as $$
declare
  selected text[];
  request_id bigint;
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_day is null or coalesce(cardinality(p_names), 0) not between 1 and 50 then raise exception 'bad_request'; end if;
  select array_agg(distinct s.name order by s.name) into selected
    from public.submissions s where s.day = p_day and s.state = '완료' and s.name = any(p_names)
    and not exists (select 1 from public.users u where u.name = s.name and u.hidden);
  if cardinality(selected) is distinct from cardinality(p_names) then raise exception 'bad_request'; end if;
  insert into public.iwizard_requests(actor, day, names) values(p_actor, p_day, selected)
    on conflict(actor, day, names) where status = 'pending' do update set actor = excluded.actor
    returning id into request_id;
  return request_id;
end;
$$;

-- 20261128000100 app_iwizard_jobs — 열람자도 진행 보기
create or replace function public.app_iwizard_jobs(p_actor text, p_day date)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'actor', actor, 'day', day, 'names', to_jsonb(names), 'status', status,
      'stage', stage, 'error', error, 'worker_id', worker_id, 'created_at', created_at, 'updated_at', updated_at) order by id desc)
    from public.iwizard_requests where day = p_day), '[]'::jsonb);
end;
$$;
