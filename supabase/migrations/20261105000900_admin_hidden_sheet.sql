-- 6차 A(사용자 요청 2026-11-05): 숨은 계정(users.hidden) + 현황을 구글 시트로 내보낼 시트 ID + 지난 날 일일 완료 현황.
-- hidden = 로그인은 되지만 어떤 명단에도 안 보인다: 로그인 이름 목록(app_names)·[사용자 관리](app_users)·대시보드
-- 조사자/오늘 제출(app_dashboard)·[여러 명 추가]의 '이미 있음'(app_user_save create_only → bad_request).
-- admin 계정 만들기와 소유자 넘기기는 데이터라 여기서 하지 않는다 — docs/deploy-b6.md의 SQL을 사람이 돌린다(PIN이 저장소에 남지 않게).
-- 소유자 규칙은 is_owner만 본다(이름을 박지 않는다). app_seed_users의 '배준호'는 빈 표(새 설치·테스트)를 처음 채울 때만 쓴다.
alter table public.users add column if not exists hidden boolean not null default false;

-- 시트 ID(내보내기 대상). 이미 있으면 그대로.
insert into public.settings (key, value) values ('sheet_id', '"11Kv_1MlfTgpPpQ2vJRq_TsHYbaz4ZWA7Aw8Cch2p7kg"')
on conflict (key) do nothing;

create or replace function public.app_names()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  return jsonb_build_object('names', coalesce(
    (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and not u.hidden), '[]'::jsonb));
end;
$$;

create or replace function public.app_users(p_actor text)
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
       from public.users as u where not u.hidden),
    '[]'::jsonb));
end;
$$;

-- 20261104000400_owner.sql 본문 + 숨은 계정 [추가] 검사.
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
  -- 숨은 계정(admin)은 [추가]에서 '이미 있음'으로도 드러나지 않게 이름 규칙 오류처럼 돌려준다.
  if v_exists and p_create_only and v_row.hidden then
    raise exception 'bad_request';
  end if;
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


-- 20261105000600_last_run_requested_at.sql 본문 + 숨은 계정은 조사자·오늘 제출에서 뺌 + 관리자에게 sheet_id.
create or replace function public.app_dashboard(p_actor text, p_city_id bigint, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_cities jsonb;
  v_city public.cities;
  v_deadline jsonb;
  v_assign_defaults jsonb;
  v_last_run jsonb;
begin
  v_me := public.app_me(p_actor);

  v_cities := coalesce(
    (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c),
    '[]'::jsonb);
  v_deadline := coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb);
  -- 오류·경고 글은 관리자에게만(조사자는 상태·날짜·끝난 시각만).
  v_last_run := (select jsonb_build_object('id', r.id, 'day', r.day, 'status', r.status, 'reason', r.reason,
                                           'finished_at', r.finished_at, 'requested_at', r.requested_at)
                        || case when public.is_admin(p_actor)
                                then jsonb_build_object('warnings', r.warnings, 'error', r.error) else '{}'::jsonb end
                   from public.compute_runs as r order by r.id desc limit 1);

  if p_city_id is not null then
    select * into v_city from public.cities as c where c.id = p_city_id;
    if not found then
      raise exception 'not_found';
    end if;
  else
    select * into v_city from public.cities as c order by c.id limit 1;
  end if;

  if v_city.id is null then
    return jsonb_build_object(
      'me', v_me, 'cities', v_cities, 'city_id', null::bigint, 'today', p_today, 'deadline', v_deadline,
      'last_processed_day', null::date, 'total_m', null::double precision, 'total_src', null::text,
      'assign_defaults', null::jsonb, 'sheet_imported_at', null::timestamptz,
      'period_from', null::date, 'period_to', null::date, 'main_period_from', null::date, 'main_period_to', null::date,
      'last_assign', jsonb_build_object('main', null::jsonb, 'alley', null::jsonb), 'locals', '[]'::jsonb, 'main_road_k', null::jsonb,
      'main_calc', null::text, 'last_run', v_last_run,
      'surveyors', '[]'::jsonb, 'submissions', '[]'::jsonb,
      'boundaries', '[]'::jsonb, 'daily', '[]'::jsonb, 'daily_done', '[]'::jsonb)
      || case when public.is_admin(p_actor)
              then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
              else '{}'::jsonb end;
  end if;

  v_assign_defaults := (select r.params from public.assign_runs as r where r.city_id = v_city.id order by r.id desc limit 1);

  return jsonb_build_object(
    'me', v_me,
    'cities', v_cities,
    'city_id', v_city.id,
    'today', p_today,
    'deadline', v_deadline,
    'last_processed_day', v_city.last_processed_day,
    'total_m', v_city.total_m,
    'total_src', v_city.total_src,
    'assign_defaults', v_assign_defaults,
    'sheet_imported_at', v_city.sheet_imported_at,
    'period_from', v_city.period_from,
    'period_to', v_city.period_to,
    'main_period_from', v_city.main_period_from,
    'main_period_to', v_city.main_period_to,
    'last_assign', jsonb_build_object(
      'main', (select r.params from public.assign_runs as r where r.city_id = v_city.id and r.undone_at is null
                 and (r.items -> 0 ->> 'bid') like 'M-%' order by r.id desc limit 1),
      'alley', (select r.params from public.assign_runs as r where r.city_id = v_city.id and r.undone_at is null
                  and (r.items -> 0 ->> 'bid') not like 'M-%' order by r.id desc limit 1)),
    'locals', to_jsonb(v_city.locals),
    'main_road_k', to_jsonb(v_city.main_road_k),
    'main_calc', v_city.main_calc,
    'last_run', v_last_run,
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor and not u.hidden),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_today
           and not exists (select 1 from public.users as h where h.name = s.name and h.hidden)),
      '[]'::jsonb),
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'bid', b.bid, 'kind', b.kind, 'week', b.week, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
          'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m_shown, 'manual_done', b.manual_done,
        'status_by_hand', b.status_by_hand,
          'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
          'note', b.note) order by b.bid collate "C")
         from public.v_boundaries as b where b.city_id = v_city.id),
      '[]'::jsonb),
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.day desc, d.name collate "C")
         from public.daily_km as d where d.city_id = v_city.id),
      '[]'::jsonb),
    'daily_done', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'done_m', d.done_m, 'done_boundaries', d.done_boundaries)
                        order by d.day desc, d.name collate "C")
         from public.daily_done as d where d.city_id = v_city.id and d.day > p_today - 14 and d.day <= p_today),
      '[]'::jsonb)
  ) || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 시트 ID 쓰기(관리자). 구글 시트 ID 모양(영숫자·-·_, 20~100자)만.
create function public.app_sheet_id_set(p_actor text, p_value text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_value is null or p_value !~ '^[A-Za-z0-9_-]{20,100}$' then
    raise exception 'bad_request';
  end if;
  insert into public.settings (key, value) values ('sheet_id', to_jsonb(p_value))
  on conflict (key) do update set value = excluded.value;
  return jsonb_build_object('sheet_id', p_value);
end;
$$;

-- 지난 날 일일 완료 현황(대시보드는 14일치만 준다). 활성 사용자 누구나. computed = 그날 줄이 있거나, 그날 성공한
-- 계산 run이 있거나, 매일 계산 run이 하나도 없던 때(옛 기록뿐)이고 그날 ≤ last_processed_day — 화면 doneSummary와 같은 뜻.
create function public.app_daily_done_for(p_actor text, p_city bigint, p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_city public.cities;
  v_done jsonb;
begin
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  select * into v_city from public.cities as c where c.id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  v_done := coalesce(
    (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'done_m', d.done_m, 'done_boundaries', d.done_boundaries)
                      order by d.name collate "C")
       from public.daily_done as d where d.city_id = p_city and d.day = p_day),
    '[]'::jsonb);
  return jsonb_build_object(
    'day', p_day,
    'computed', jsonb_array_length(v_done) > 0
      or exists (select 1 from public.compute_runs as r where r.day = p_day and r.status = 'ok')
      or (not exists (select 1 from public.compute_runs) and v_city.last_processed_day is not null and p_day <= v_city.last_processed_day),
    'daily_done', v_done,
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.name collate "C")
         from public.daily_km as d where d.city_id = p_city and d.day = p_day),
      '[]'::jsonb));
end;
$$;

revoke all on function public.app_sheet_id_set(text, text) from public, anon, authenticated;
revoke all on function public.app_daily_done_for(text, bigint, date) from public, anon, authenticated;
grant execute on function public.app_sheet_id_set(text, text) to service_role;
grant execute on function public.app_daily_done_for(text, bigint, date) to service_role;
