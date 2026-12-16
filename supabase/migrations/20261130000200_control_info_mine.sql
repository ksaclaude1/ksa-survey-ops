-- 176차 업로더 [통제정보 다운받기](사용자 11-30): 업로더는 도시를 모른다 → 내 도시 = 나한테 배정된 바운더리가 가장 많은 도시,
-- 없으면 가장 최근에 통제정보가 '완료'된 도시. 돌려주는 것은 app_control_info_status와 같은 모양 + city(이름). 도시가 없으면 null.
create or replace function public.app_control_info_mine(p_actor text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_city bigint;
begin
  perform public.app_me(p_actor); -- 활성 사용자만(아니면 app_me가 막는다)
  select b.city_id into v_city from public.boundaries as b
   where b.assignee = p_actor group by b.city_id order by count(*) desc, b.city_id limit 1;
  if v_city is null then
    select ci.city_id into v_city from public.control_info as ci where ci.status = '완료' order by ci.day desc, ci.city_id limit 1;
  end if;
  if v_city is null then
    return null;
  end if;
  return public.app_control_info_status(p_actor, v_city)
         || jsonb_build_object('city', (select c.name from public.cities as c where c.id = v_city));
end;
$$;

revoke all on function public.app_control_info_mine(text) from public, anon, authenticated;
grant execute on function public.app_control_info_mine(text) to service_role;
