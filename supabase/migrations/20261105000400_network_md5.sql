-- Plan 4 T4: KSA 도로망(_link.dat 등)을 도시 추가 화면에서 올린 뒤 _link.dat의 Drive md5를 도시에 저장한다.
-- 계산(Task 6)은 조사자 link_md5와 이 값이 다르면 그 조사자 rst를 그 도시 계산에서 뺀다. md5는 Edge가 Drive에서 읽은 값.
create function public.app_city_set_network_md5(p_actor text, p_city bigint, p_md5 text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_md5 is null or p_md5 !~ '^[0-9a-f]{32}$' then
    raise exception 'bad_request';
  end if;
  update public.cities set network_md5 = p_md5 where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('network_md5', p_md5);
end;
$$;

-- [도시 설정]의 "KSA 도로망: 있음/없음" — 관리자만(도로망 올리기도 관리자).
create function public.app_city_network_md5(p_actor text, p_city bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_md5 text;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select network_md5 into v_md5 from public.cities where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('network_md5', v_md5);
end;
$$;

revoke all on function public.app_city_set_network_md5(text, bigint, text) from public, anon, authenticated;
revoke all on function public.app_city_network_md5(text, bigint) from public, anon, authenticated;
grant execute on function public.app_city_set_network_md5(text, bigint, text) to service_role;
grant execute on function public.app_city_network_md5(text, bigint) to service_role;
