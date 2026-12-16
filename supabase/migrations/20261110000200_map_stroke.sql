-- 58차(사용자 2026-11-10 "바운더리 선 색깔도 바꿀 수 있게 해줘"):
-- settings 'map_stroke' = {"<city_id>": {"boundary_stroke": "#RRGGBB" | "status", "boundary_stroke_w": null | 1~4}} — 바운더리 선.
-- "status" = 상태 색(58차 전 그대로), 색 = 모든 상태 그 색 하나. 없는 도시 = 기본(상태 색, 굵기는 map_style 그대로 — 화면이 정한다). 관리자가 [레이어·설정] → 바운더리 선 색으로 도시마다 저장
-- (app_map_stroke_set — 한 도시 키만), 누구나 map_settings로 읽는다. 조사자는 자기 브라우저에서만 바꿔 본다(localStorage).
insert into public.settings (key, value) values ('map_stroke', '{}')
on conflict (key) do nothing;

-- 20261108000700_map_order.sql 본문 + map_stroke.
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
    'map_centers', coalesce((select s.value from public.settings as s where s.key = 'map_centers' and jsonb_typeof(s.value) = 'object'), '{}'::jsonb),
    'map_order', coalesce((select s.value from public.settings as s where s.key = 'map_order' and jsonb_typeof(s.value) = 'object'), '{}'::jsonb),
    'map_stroke', coalesce((select s.value from public.settings as s where s.key = 'map_stroke' and jsonb_typeof(s.value) = 'object'), '{}'::jsonb));
end;
$$;

-- p_value null(SQL null·jsonb 'null') = 그 도시 값 지우기. 돌려주는 값 = 모든 도시 map_stroke.
create function public.app_map_stroke_set(p_actor text, p_city bigint, p_value jsonb)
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
  if p_value is not null and (jsonb_typeof(p_value) is distinct from 'object'
     or (select count(*) from jsonb_object_keys(p_value)) <> 2
     or jsonb_typeof(p_value -> 'boundary_stroke') is distinct from 'string'
     or not ((p_value ->> 'boundary_stroke') = 'status' or (p_value ->> 'boundary_stroke') ~ '^#[0-9A-Fa-f]{6}$')
     or not (jsonb_typeof(p_value -> 'boundary_stroke_w') = 'null'
             or (p_value -> 'boundary_stroke_w') in ('1'::jsonb, '2'::jsonb, '3'::jsonb, '4'::jsonb))) then
    raise exception 'bad_request';
  end if;
  insert into public.settings (key, value) values ('map_stroke', '{}') on conflict (key) do nothing;
  update public.settings as s
     set value = case when p_value is null then (case when jsonb_typeof(s.value) = 'object' then s.value else '{}'::jsonb end) - p_city::text
                      else (case when jsonb_typeof(s.value) = 'object' then s.value else '{}'::jsonb end) || jsonb_build_object(p_city::text, p_value) end
   where s.key = 'map_stroke'
  returning s.value into v_all;
  return v_all;
end;
$$;
revoke all on function public.app_map_stroke_set(text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.app_map_stroke_set(text, bigint, jsonb) to service_role;
