-- 24차(사용자 요청 2026-11-06 "기존에 추가 되어 있는 항목들은 유지해주고 새로 추가할 바운더리만 추가"): [바운더리 다시 가져오기]의
-- "새 바운더리만 추가" — 이미 있는 bid(대소문자 무시, 종류 무관 — 16차 이름 규칙과 같게)는 한 글자도 안 건드리고 없는 것만 넣는다.
-- app_boundaries_upsert는 on conflict do update라 쓸 수 없어 새 함수(기존 함수는 다시 정의하지 않는다). 화면이 이미 걸러 보내지만
-- 그 사이 다른 창에서 같은 bid가 생겼어도 여기서 한 번 더 빠진다. 요청 안의 대소문자만 다른 쌍은 앞의 것만.
-- kind = 준 값 > 'alley'(새 행뿐이라 기존 값이 없다), 'M-' 접두어 ⇔ main 규칙은 upsert와 같다. 행 모양·상한은 TS(boundaryRowsArg).
-- 화면은 이 action(boundaries_add_only)을 빈 rows로 먼저 불러 서버가 새 판인지 본다(옛 Edge = 모르는 action 400).
-- 17차 판 번호: 넣은 행이 없으면 insert 문장 트리거의 새 행 표가 비어 판이 안 오른다.
create function public.app_boundaries_insert_new(p_actor text, p_city bigint, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total int;
  v_inserted int;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  -- 16차 이름 바꾸기(app_boundary_rename)와 같은 도시 행 잠금 — 그 사이 다른 창이 'B-1'→'b-4'로 바꿔 대소문자만 다른 두 행이
  -- 생기지 않게(잠금 순서 도시 → 바운더리 → poly_revs, rename과 같아 교착 없음).
  perform 1 from public.cities where id = p_city for no key update;
  if not found then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'bad_request';
  end if;

  v_total := jsonb_array_length(p_rows);
  if v_total = 0 then
    return jsonb_build_object('inserted', 0, 'skipped', 0);
  end if;

  if exists (select 1 from jsonb_array_elements(p_rows) as r
              where jsonb_typeof(coalesce(r.value -> 'kind', 'null')) not in ('string', 'null')
                 or (r.value ->> 'kind') not in ('alley', 'main')
                 or ((r.value ->> 'bid') like 'M-%') <> (coalesce(r.value ->> 'kind', 'alley') = 'main')) then
    raise exception 'bad_request';
  end if;

  insert into public.boundaries (city_id, bid, polygon, link_count, length_m, kind)
  select p_city, n.bid, n.polygon, n.link_count, n.length_m, n.kind
    from (select distinct on (lower(r.value ->> 'bid'))
                 r.value ->> 'bid' as bid, r.value -> 'polygon' as polygon,
                 coalesce((r.value ->> 'link_count')::int, 0) as link_count,
                 coalesce((r.value ->> 'length_m')::double precision, 0) as length_m,
                 coalesce(r.value ->> 'kind', 'alley') as kind
            from jsonb_array_elements(p_rows) with ordinality as r(value, n)
           order by lower(r.value ->> 'bid'), r.n) as n
   where not exists (select 1 from public.boundaries as b where b.city_id = p_city and lower(b.bid) = lower(n.bid))
  on conflict (city_id, bid) do nothing;
  get diagnostics v_inserted = row_count;

  return jsonb_build_object('inserted', v_inserted, 'skipped', v_total - v_inserted);
end;
$$;
revoke all on function public.app_boundaries_insert_new(text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.app_boundaries_insert_new(text, bigint, jsonb) to service_role;
