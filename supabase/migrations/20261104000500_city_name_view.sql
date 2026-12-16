-- 5차 B: 지도가 도시를 열 때 그 도시의 링크 SHP를 Drive에서 바로 읽는다(link_files·asset_get). 조사자도 지도를 보므로
-- app_city_name(관리자 전용)과 달리 활성 사용자면 누구나 — 권한은 읽기뿐, 도시 이름(Drive 경로)만 돌려준다.
create function public.app_city_name_view(p_actor text, p_city bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
begin
  perform public.app_me(p_actor); -- 비활성·없는 사용자는 not_found

  select name into v_name from public.cities where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;

  return jsonb_build_object('name', v_name);
end;
$$;

revoke all on function public.app_city_name_view(text, bigint) from public, anon, authenticated;
grant execute on function public.app_city_name_view(text, bigint) to service_role;
