-- 100차 기준(사용자 2026-11-15 「KSA 기준 맞아 … 싹 고쳐」): 웹 링크 SHP(네트워크_링크/{도시}/LINK.*)는 러너가 KSA 도로망으로 만들어 덮는다
-- (ci.compute.sync_web_links). 덮었으면 그 전 웹 링크 번호로 만든 메인 링크 묶음은 다른 링크를 가리키므로 도시 link_rev를 올려 "옛 링크 기준"
-- (link_stale)으로 만든다 — 엔진은 계산에서 빼고, 화면은 메인도로 링크 파일을 다시 올리라고 안내한다(63차 같은 길).
create or replace function public.compute_web_links_synced(p_city bigint)
returns void
language sql
security definer
set search_path = public
as $$
  update public.cities set link_rev = link_rev + 1 where id = p_city;
$$;
revoke all on function public.compute_web_links_synced(bigint) from public, anon, authenticated;
grant execute on function public.compute_web_links_synced(bigint) to service_role;
