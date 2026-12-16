-- 176차 고침(사용자 11-30 "통제정보는 날짜가 안 떠"): 리야드 2차 배정이 가장 많은 사람은 통제정보가 없는 도시가 골라져 날짜가 비었다.
-- 내 도시 = 배정된 도시 중 통제정보 '완료'가 있는 도시를 먼저(그중 배정이 많은 순). 배정 도시 모두 없으면 예전처럼 배정 많은 도시(→ 없음).
-- 배정이 아예 없으면 가장 최근에 통제정보가 '완료'된 도시. 돌려주는 모양은 같다.
create or replace function public.app_control_info_mine(p_actor text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_city bigint;
begin
  perform public.app_me(p_actor); -- 활성 사용자만(아니면 app_me가 막는다)
  select b.city_id into v_city from public.boundaries as b
   where b.assignee = p_actor group by b.city_id
   order by exists (select 1 from public.control_info as ci where ci.city_id = b.city_id and ci.status = '완료') desc,
            count(*) desc, b.city_id
   limit 1;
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
