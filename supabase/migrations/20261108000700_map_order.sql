-- 49차 B(사용자 2026-11-08 "링크보다 바운더리가 더 위에서 보이게. 지도 설정에서 이 위치도 수정되게"):
-- settings 'map_order' = {"<city_id>": "boundary" | "link"} — 지도에서 위에 그릴 것. 없는 도시 = 'boundary'(바운더리가 링크 위).
-- 관리자가 [레이어·설정] → 위에 보일 것으로 도시마다 저장(app_map_order_set — 한 도시 키만), 누구나 map_settings로 읽는다.
-- 조사자는 자기 브라우저에서만 바꿔 본다(화면 localStorage, 서버에 안 씀).
insert into public.settings (key, value) values ('map_order', '{}')
on conflict (key) do nothing;

-- 20261108000300_map_daily.sql 본문 + map_order.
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
    'map_order', coalesce((select s.value from public.settings as s where s.key = 'map_order' and jsonb_typeof(s.value) = 'object'), '{}'::jsonb));
end;
$$;

-- p_top = 'boundary' | 'link'. 돌려주는 값 = 모든 도시 map_order.
create function public.app_map_order_set(p_actor text, p_city bigint, p_top text)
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
  if p_top is null or p_top not in ('boundary', 'link') then
    raise exception 'bad_request';
  end if;
  insert into public.settings (key, value) values ('map_order', '{}') on conflict (key) do nothing;
  update public.settings as s
     set value = (case when jsonb_typeof(s.value) = 'object' then s.value else '{}'::jsonb end) || jsonb_build_object(p_city::text, p_top)
   where s.key = 'map_order'
  returning s.value into v_all;
  return v_all;
end;
$$;
revoke all on function public.app_map_order_set(text, bigint, text) from public, anon, authenticated;
grant execute on function public.app_map_order_set(text, bigint, text) to service_role;
