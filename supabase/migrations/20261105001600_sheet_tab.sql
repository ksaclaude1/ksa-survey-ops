-- 11차 B [시트 업로드]: 도시마다 덮어쓸 기존 시트 탭(cities.sheet_tab, 예: '리야드 V37 2차'). null = 아직 안 고름 —
-- 업로드 대화상자가 고르게 하고, 고른 탭으로 업로드하면 여기에 저장된다. 시트로 만든 도시는 가져온 탭을 바로 기록.
-- 기존 함수는 다시 정의하지 않는다(app_dashboard 등은 다른 브랜치) — 읽기·쓰기 작은 함수 둘만.

alter table public.cities add column sheet_tab text check (sheet_tab is null or length(sheet_tab) between 1 and 100);

-- 관리자만. sheet_only도 같이(업로드가 비활성 조사자 이름을 받을지 가른다).
create function public.app_city_sheet_tab(p_actor text, p_city bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_city public.cities;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select * into v_city from public.cities where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('sheet_tab', v_city.sheet_tab, 'sheet_only', v_city.sheet_only);
end;
$$;

-- p_tab null = 연결 해제. 탭 이름 상한 100자(구글) — TS tabArg와 같은 이중 방어.
create function public.app_city_set_sheet_tab(p_actor text, p_city bigint, p_tab text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_tab is not null and length(p_tab) not between 1 and 100 then
    raise exception 'bad_request';
  end if;
  update public.cities set sheet_tab = p_tab where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('sheet_tab', p_tab);
end;
$$;

revoke all on function public.app_city_sheet_tab(text, bigint) from public, anon, authenticated;
revoke all on function public.app_city_set_sheet_tab(text, bigint, text) from public, anon, authenticated;
grant execute on function public.app_city_sheet_tab(text, bigint) to service_role;
grant execute on function public.app_city_set_sheet_tab(text, bigint, text) to service_role;

-- 시트 쓰기 문맥(service_role만): 도시별 연결 탭 {city_id: sheet_tab}과 사용자 이름 전부. 매일 계산(ci/compute.py)이
-- 연결된 탭에 쓰고(없으면 도시 이름 탭), 앱 값이 빈 조사자 칸은 사용자 이름일 때만 비운다(사람 메모는 남김) — [시트 업로드]도
-- 관리자 확인 뒤 같은 함수로 users를 받는다. sheet_only_city_ids와 같은 패턴(기존 함수 재정의 없음).
create function public.sheet_write_context()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'tabs', coalesce((select jsonb_object_agg(c.id::text, c.sheet_tab) from public.cities as c where c.sheet_tab is not null), '{}'::jsonb),
    'users', coalesce((select jsonb_agg(u.name order by u.name collate "C") from public.users as u), '[]'::jsonb));
$$;

revoke all on function public.sheet_write_context() from public, anon, authenticated;
grant execute on function public.sheet_write_context() to service_role;
