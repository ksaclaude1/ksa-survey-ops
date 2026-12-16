-- 23차(사용자 요청 2026-11-06): 시트 도시(리야드 1차·2차)의 등록 안 된 조사자 이름을 계정 없이 현황에 그대로.
-- users.placeholder = "시트에서 온 이름표" — 계정이 아니다. boundaries.assignee·daily_km.name 등이 users(name)를
-- 참조하므로(FK) 이름은 users 행으로 두되, 아래 check로 늘 hidden + 비활성 + 관리자 아님이다:
--   로그인(app_roster·is_admin·app_me = active만), 로그인 이름 목록(app_names), [사용자 관리](app_users),
--   조사자 명단·배분(surveyors = active만), 오늘 제출(hidden 제외) — 기존 함수가 이미 그 조건으로 걸러서 다시 정의할
--   함수가 없다(17차 app_dashboard_light 복사본도 그대로). 배정·일일 거리는 기존 app_sheet_city_inactive(비활성
--   조사자만)가 그대로 채우고, [시트 업로드]는 sheet_write_context(전체 users)로 그 이름을 그대로 쓴다.
-- 이름표는 Drive 폴더가 되지 않으니 폴더 이름 규칙(validSegment)·20자 상한 대신 1~100자만 본다(실제 사람 이름은 그대로 20자).
-- 다시 돌려도 안전하게(if not exists·drop if exists·create or replace) — 데이터 변환 테스트가 이 파일을 한 번 더 돌린다.

alter table public.users add column if not exists placeholder boolean not null default false;

alter table public.users drop constraint if exists users_name_check;
alter table public.users add constraint users_name_check
  check (length(name) between 1 and 20 or (placeholder and length(name) between 1 and 100));

alter table public.users drop constraint if exists users_placeholder_check;
alter table public.users add constraint users_placeholder_check
  check (not placeholder or (hidden and not active and is_surveyor and not is_admin and not is_owner));

-- 기존 데이터: 6~7차 [시트에서 도시 만들기]가 만든 비활성 조사자(sheet_city_users)를 이름표로 바꾼다. 알아보는 조건(모두):
--   비활성·조사자·관리자 아님·소유자 아님·숨김 아님(진짜 사람이 쓸 수 있던 계정 모양이 아님),
--   제출(submissions)·계산 결과(daily_done)가 한 번도 없음(앱으로 일한 적 없음 = 로그인해 올린 적 없음),
--   sheet_only 도시에서 배정·일일 거리로 쓰이고, 보통 도시에서는 한 번도 안 쓰임,
--   2026-11-04 00:00 UTC 이후에 만든 계정(시트 이름 자동 계정 sheet_city_users는 6차 D = 2026-11-05에 생겼다 — 그 전 계정은
--   사람이 만든 것. 하루 여유).
-- 같은 조건의 읽기 전용 확인 쿼리: docs/b23-precheck.sql(배포 전에 SQL Editor에서 돌려 결과를 확인한다).
-- pin_entry는 바꾸지 않는다(이름표는 active가 될 수 없어 PIN이 쓰일 일이 없다). 이미 이름표면 건드리지 않는다(멱등).
update public.users as u set hidden = true, placeholder = true
 where not u.placeholder and not u.active and u.is_surveyor and not u.is_admin and not u.is_owner and not u.hidden
   and u.created_at >= timestamptz '2026-11-04 00:00+00'
   and not exists (select 1 from public.submissions as s where s.name = u.name)
   and not exists (select 1 from public.daily_done as d where d.name = u.name)
   and (exists (select 1 from public.boundaries as b join public.cities as c on c.id = b.city_id
                 where b.assignee = u.name and c.sheet_only)
        or exists (select 1 from public.daily_km as k join public.cities as c on c.id = k.city_id
                    where k.name = u.name and c.sheet_only))
   and not exists (select 1 from public.boundaries as b join public.cities as c on c.id = b.city_id
                    where b.assignee = u.name and not c.sheet_only)
   and not exists (select 1 from public.daily_km as k join public.cities as c on c.id = k.city_id
                    where k.name = u.name and not c.sheet_only);

-- [시트에서 도시 만들기]의 이름 단계(옛 sheet_city_users가 app_user_save로 비활성 계정을 만들던 것을 대신한다).
-- 없는 이름 → 이름표(created). 이미 있고 app_sheet_city_inactive가 채울 수 있는 이름(이름표, 비활성 조사자) → existed.
-- 그 밖의 기존 계정(활성 사람·비조사자·숨은 진짜 계정 admin)과 같은 이름, 1~100자가 아니거나 제어 문자가 든 이름 →
-- skipped(화면이 '모르는 이름'·경고로 남긴다. 숨은 계정은 다른 skipped와 구별되지 않아 드러나지 않는다).
create or replace function public.app_sheet_city_names(p_actor text, p_names jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
  v_row public.users;
  v_created jsonb := '[]'::jsonb;
  v_existed jsonb := '[]'::jsonb;
  v_skipped jsonb := '[]'::jsonb;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if jsonb_typeof(p_names) is distinct from 'array'
     or exists (select 1 from jsonb_array_elements(p_names) as e where jsonb_typeof(e.value) <> 'string') then
    raise exception 'bad_request';
  end if;

  for v_name in select e.value #>> '{}' from jsonb_array_elements(p_names) as e loop
    if length(v_name) not between 1 and 100 or v_name ~ '[[:cntrl:]]' then
      v_skipped := v_skipped || to_jsonb(v_name);
      continue;
    end if;
    select * into v_row from public.users where name = v_name;
    if found then
      if v_row.placeholder or (v_row.is_surveyor and not v_row.active) then
        v_existed := v_existed || to_jsonb(v_name);
      else
        v_skipped := v_skipped || to_jsonb(v_name);
      end if;
      continue;
    end if;
    -- pin_entry '!'는 "<salt>:<hash>" 모양이 아니라 어떤 PIN과도 안 맞는다(그리고 비활성이라 명단에 오르지도 않는다).
    insert into public.users (name, pin_entry, is_admin, is_surveyor, active, hidden, placeholder)
    values (v_name, '!', false, true, false, true, true)
    on conflict (name) do nothing;
    if found then
      v_created := v_created || to_jsonb(v_name);
    else
      v_existed := v_existed || to_jsonb(v_name); -- 동시에 다른 요청이 먼저 만든 경우
    end if;
  end loop;

  return jsonb_build_object('created', v_created, 'existed', v_existed, 'skipped', v_skipped);
end;
$$;

revoke all on function public.app_sheet_city_names(text, jsonb) from public, anon, authenticated;
grant execute on function public.app_sheet_city_names(text, jsonb) to service_role;

-- 리뷰 M3: [여러 명 추가]가 bad_request(숨은 계정 규칙)를 받았을 때 그 이름이 이름표인지(관리자 전용). 이름표는 현황에 이미
-- 보이는 이름이라 알려 줘도 된다. 숨은 진짜 계정은 false — 그대로 '이름 규칙' 오류로 보인다.
create or replace function public.app_is_placeholder(p_actor text, p_name text)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  return exists (select 1 from public.users where name = p_name and placeholder);
end;
$$;

revoke all on function public.app_is_placeholder(text, text) from public, anon, authenticated;
grant execute on function public.app_is_placeholder(text, text) to service_role;
