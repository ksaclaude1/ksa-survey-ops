-- 45차 지도(사용자 2026-11-08 "바운더리가 없어도 지도 자동으로 그 지역으로 · 지도에 일일 현황 버튼").
-- 1) settings 'map_centers' = {"<city_id>": {"lat", "lon", "zoom"}} — 관리자가 [레이어·설정] → [지금 화면을 이 도시 기본 위치로]로
--    도시마다 저장(app_map_center_set, 한 도시 키만 바꿔 다른 도시 값을 덮지 않는다), 누구나 map_settings로 읽는다.
--    모양은 TS(app.ts mapCenterArg)가 엄격하게(위도·경도 범위·확대 3~19 정수·다른 키 없음), 여기선 겉모양만.
-- 2) app_map_daily_links: 그날(p_day)까지 센 링크와 그날 센 링크(counted_links, 종류 합침) — 로그인한 누구나, 도시마다.
insert into public.settings (key, value) values ('map_centers', '{}')
on conflict (key) do nothing;

-- 20261105001000_map_settings.sql 본문 + map_centers.
create or replace function public.app_map_settings(p_actor text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor);
  return jsonb_build_object(
    'map_style', coalesce((select s.value from public.settings as s where s.key = 'map_style'), 'null'::jsonb),
    'maps_api_key', coalesce((select s.value #>> '{}' from public.settings as s where s.key = 'maps_api_key'), ''),
    'map_centers', coalesce((select s.value from public.settings as s where s.key = 'map_centers' and jsonb_typeof(s.value) = 'object'), '{}'::jsonb));
end;
$$;

-- p_value null(SQL null·jsonb 'null') = 그 도시 기본 위치 지우기.
create function public.app_map_center_set(p_actor text, p_city bigint, p_value jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_all jsonb;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities as c where c.id = p_city) then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_value) = 'null' then
    p_value := null; -- PostgREST는 JSON null을 jsonb 'null'로 넘긴다
  end if;
  if p_value is not null and (jsonb_typeof(p_value) is distinct from 'object' or jsonb_typeof(p_value -> 'lat') is distinct from 'number'
     or jsonb_typeof(p_value -> 'lon') is distinct from 'number' or jsonb_typeof(p_value -> 'zoom') is distinct from 'number') then
    raise exception 'bad_request';
  end if;
  insert into public.settings (key, value) values ('map_centers', '{}') on conflict (key) do nothing;
  update public.settings as s
     set value = case when p_value is null then (case when jsonb_typeof(s.value) = 'object' then s.value else '{}'::jsonb end) - p_city::text
                      else (case when jsonb_typeof(s.value) = 'object' then s.value else '{}'::jsonb end) || jsonb_build_object(p_city::text, p_value) end
   where s.key = 'map_centers'
  returning s.value into v_all;
  return v_all;
end;
$$;
revoke all on function public.app_map_center_set(text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.app_map_center_set(text, bigint, jsonb) to service_role;

-- 링크 번호 = 엔진 link_idx = 도시 LINK 레코드 번호(지도 순서가 아니다 — 화면이 .ksl 판 2 번호표로 지도 번호로 바꾼다). 두 종류(골목·메인)를 합쳐 중복 없이 오름차순.
create function public.app_map_daily_links(p_actor text, p_city bigint, p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor);
  if not exists (select 1 from public.cities as c where c.id = p_city) then
    raise exception 'not_found';
  end if;
  return jsonb_build_object(
    'done', coalesce((select jsonb_agg(i order by i) from (select distinct k.link_idx as i from public.counted_links as k
                                                            where k.city_id = p_city and k.first_day <= p_day) as d), '[]'::jsonb),
    'on', coalesce((select jsonb_agg(i order by i) from (select distinct k.link_idx as i from public.counted_links as k
                                                          where k.city_id = p_city and k.first_day = p_day) as d), '[]'::jsonb));
end;
$$;
revoke all on function public.app_map_daily_links(text, bigint, date) from public, anon, authenticated;
grant execute on function public.app_map_daily_links(text, bigint, date) to service_role;
