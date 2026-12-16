-- 63차(사용자 2026-11-10 "메인도로 바운더리는 링크로 분배할 수도 있어야 돼. 링크 shp을 올리면 선택한 속성별로 나눌 수 있게" ·
--   보정 1 "메인도로 RK1,2,3 다 따로 링크 파일을 올릴 수도 있어 … 메인도로는 바운더리가 없어. 링크 파일만 있으면 그걸로만 계산해야 돼"):
--   메인 링크 묶음 = 링크 SHP의 고른 속성 값마다 메인 바운더리 하나. 폴리곤은 없다(polygon = '[]' — 열이 not null이고, 시트 도시처럼
--   '[]'가 이미 "도형 없음"으로 어디서나 쓰인다). 배정은 boundaries.link_idx(엔진 레코드 번호, 정렬·중복 없음) 그대로.
--   boundaries.link_box = [x0, y0, x1, y1] 그 링크들 범위(배분 무게중심·지도 맞추기 — 화면엔 링크 모양이 늘 있지 않다).
--   length_src 'links' = Σ LINK_LEN. 저장 함수 셋·[추가] 연장 바꾸기(app_boundaries_attr_length)·대시보드 둘·app_boundary_row·
--   compute_targets가 싣는다(+ link_stale — 링크망이 바뀐 뒤 옛 판 묶음은 엔진이 뺀다, 아래 link_rev). [전체](app_overview)는 안 싣는다 — [전체] 지도는 폴리곤 있는 바운더리만 그린다(링크 묶음은 도시 탭에서).
-- 본문은 모두 가장 최근 정의(20261110000100_attr_length.sql, compute_targets는 20261107000200_rk4_field.sql) 그대로 + 위 변경만.

alter table public.boundaries add column if not exists link_idx int[];
alter table public.boundaries add column if not exists link_box double precision[];
-- 63차 리뷰(정확성): link_idx는 가져올 때의 도로망 레코드 번호다. 도시 링크망이 바뀌면(링크 [덮어쓰기] 확정·KSA 도로망 _link.dat md5가
-- 바뀜) cities.link_rev가 오르고, 그 전 판으로 만든 링크 묶음(boundaries.link_rev ≠ 도시 것)은 "옛 링크 기준" — compute_targets가
-- link_stale로 알리고 엔진은 계산에서 뺀다(같은 번호가 다른 링크를 가리켜 완료·센 링크가 조용히 틀리지 않게). 저장 함수가 저장할 때의 판을 찍는다.
alter table public.cities add column if not exists link_rev int not null default 0;
alter table public.boundaries add column if not exists link_rev int;

-- 링크 [덮어쓰기] 확정(app_link_overwrite가 boundary_overwrites에 kind 'link' 행을 넣음 — 같은 token 다시 보내기는 새 행이 없다)
create function public.link_rev_bump_on_link_overwrite()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.cities set link_rev = link_rev + 1 where id = new.city_id;
  return new;
end;
$$;
revoke all on function public.link_rev_bump_on_link_overwrite() from public, anon, authenticated;
create trigger boundary_overwrites_link_rev
after insert on public.boundary_overwrites
for each row when (new.kind = 'link') execute function public.link_rev_bump_on_link_overwrite();

-- KSA 도로망이 다른 판으로 바뀜(옛 md5가 있었고 다름 — 처음 올리는 것은 판이 안 바뀐다: 그 전 묶음은 그 링크 SHP로 맞췄다)
create function public.link_rev_bump_on_network()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.network_md5 is not null and new.network_md5 is distinct from old.network_md5 then
    new.link_rev := old.link_rev + 1;
  end if;
  return new;
end;
$$;
revoke all on function public.link_rev_bump_on_network() from public, anon, authenticated;
create trigger cities_link_rev_network
before update of network_md5 on public.cities
for each row execute function public.link_rev_bump_on_network();

-- 그 도시의 옛 링크 기준 메인 링크 묶음 수(대시보드 둘·링크 덮어쓰기 결과)
create function public.link_stale_count(p_city bigint)
returns int
language sql
stable
set search_path = public
as $$
  select count(*)::int from public.boundaries as b join public.cities as c on c.id = b.city_id
   where b.city_id = p_city and b.link_idx is not null and b.link_rev is distinct from c.link_rev;
$$;
revoke all on function public.link_stale_count(bigint) from public, anon, authenticated;

create function public.app_link_stale(p_actor text, p_city bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('link_stale', public.link_stale_count(p_city));
end;
$$;
revoke all on function public.app_link_stale(text, bigint) from public, anon, authenticated;
grant execute on function public.app_link_stale(text, bigint) to service_role;
alter table public.boundaries drop constraint if exists boundaries_length_src_check;
alter table public.boundaries add constraint boundaries_length_src_check
  check (length_src is null or length_src in ('attr', 'txt', 'geom', 'sumlen_legacy', 'links'));

-- v_boundaries는 b.*가 만들 때 굳는다 — 새 열을 실으려면 지우고 다시 만든다(20261110000100과 같은 정의).
drop view public.v_boundaries;
create view public.v_boundaries as
select
  b.*,
  public.eff_status(b) as status,
  public.eff_start(b) as start_date,
  case when b.start_manual is not null and (public.start_manual_wins(b) or b.start_auto is null) then '수정됨' else b.start_flag end as start_kind,
  public.eff_end(b) as end_date,
  case when b.end_manual is not null and (public.end_manual_wins(b) or b.end_auto is null) then '수정됨' else b.end_flag end as end_kind,
  public.done_m_shown(b) as done_m_shown,
  public.status_manual_wins(b) as status_by_hand, -- 보이는 상태가 사람이 고른 것(화면 '· 수동')
  public.is_field(b.assignee) as assignee_field
from public.boundaries as b;

revoke all on public.v_boundaries from public, anon, authenticated;

-- 63차: 행(jsonb)의 link_idx·link_box 칸 검사·꺼내기 — 저장 함수 셋과 app_boundaries_attr_length가 같이 쓴다.
create function public.link_cols_ok(r jsonb)
returns boolean
language sql
immutable
set search_path = public
as $$
  select (case jsonb_typeof(coalesce(r -> 'link_idx', 'null'))
            when 'null' then true
            when 'array' then not exists (
              select 1 from jsonb_array_elements(r -> 'link_idx') as e(v)
               where case when jsonb_typeof(e.v) = 'number'
                          then (e.v)::numeric < 0 or (e.v)::numeric > 2147483647 or (e.v)::numeric <> trunc((e.v)::numeric)
                          else true end)
            else false end)
     and (case jsonb_typeof(coalesce(r -> 'link_box', 'null'))
            when 'null' then true
            when 'array' then jsonb_array_length(r -> 'link_box') = 4
              and not exists (select 1 from jsonb_array_elements(r -> 'link_box') as e(v) where jsonb_typeof(e.v) <> 'number')
            else false end);
$$;
revoke all on function public.link_cols_ok(jsonb) from public, anon, authenticated;

-- 정렬·중복 없는 int[](없거나 null이면 null). link_cols_ok를 먼저 거친 행에만 쓴다.
create function public.link_idx_of(r jsonb)
returns int[]
language sql
immutable
set search_path = public
as $$
  select case when jsonb_typeof(r -> 'link_idx') = 'array'
              then array(select distinct (e.v)::int from jsonb_array_elements(r -> 'link_idx') as e(v) order by 1) end;
$$;
revoke all on function public.link_idx_of(jsonb) from public, anon, authenticated;

create function public.link_box_of(r jsonb)
returns double precision[]
language sql
immutable
set search_path = public
as $$
  select case when jsonb_typeof(r -> 'link_box') = 'array'
              then array(select (e.v)::double precision from jsonb_array_elements(r -> 'link_box') with ordinality as e(v, n) order by e.n) end;
$$;
revoke all on function public.link_box_of(jsonb) from public, anon, authenticated;

-- 20261110000100_attr_length.sql app_boundaries_upsert 본문 + link_idx·link_box·출처 'links'.
create or replace function public.app_boundaries_upsert(p_actor text, p_city bigint, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total int;
  v_existing int;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'bad_request';
  end if;

  v_total := jsonb_array_length(p_rows);
  if v_total = 0 then
    return jsonb_build_object('inserted', 0, 'updated', 0);
  end if;

  if exists (select 1 from jsonb_array_elements(p_rows) as r
              where jsonb_typeof(coalesce(r.value -> 'kind', 'null')) not in ('string', 'null')
                 or (r.value ->> 'kind') not in ('alley', 'main')) then
    raise exception 'bad_request';
  end if;
  -- 51차: rk4_length_m = 숫자(0 이상) 또는 null·없음(TS boundaryRowArg와 같은 이중 방어). 56차: alley_length_m도 같게,
  -- length_src = 'attr' | 'txt' | 'geom' | 'sumlen_legacy' 또는 null·없음.
  if exists (select 1 from jsonb_array_elements(p_rows) as r
              where case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision < 0
                         else jsonb_typeof(coalesce(r.value -> 'rk4_length_m', 'null')) <> 'null' end
                 or case when jsonb_typeof(r.value -> 'alley_length_m') = 'number' then (r.value ->> 'alley_length_m')::double precision < 0
                         else jsonb_typeof(coalesce(r.value -> 'alley_length_m', 'null')) <> 'null' end
                 or case when jsonb_typeof(r.value -> 'length_src') = 'string' then (r.value ->> 'length_src') not in ('attr', 'txt', 'geom', 'sumlen_legacy', 'links')
                         else jsonb_typeof(coalesce(r.value -> 'length_src', 'null')) <> 'null' end) then
    raise exception 'bad_request';
  end if;

  -- 63차: link_idx(메인 링크 묶음) = 0 이상 정수 배열 또는 null·없음, link_box = 숫자 4개 또는 null·없음(TS boundaryRowArg와 같은 이중 방어).
  if exists (select 1 from jsonb_array_elements(p_rows) as r where not public.link_cols_ok(r.value)) then
    raise exception 'bad_request';
  end if;

  -- 실제 kind = 준 값 > 기존 행 값 > 'alley'. 검사와 저장이 같은 식을 쓴다.
  if exists (select 1 from jsonb_array_elements(p_rows) as r
               left join public.boundaries as b on b.city_id = p_city and b.bid = r.value ->> 'bid'
              where ((r.value ->> 'bid') like 'M-%') <> (coalesce(r.value ->> 'kind', b.kind, 'alley') = 'main')) then
    raise exception 'bad_request';
  end if;

  select count(*) into v_existing
    from public.boundaries as b
   where b.city_id = p_city
     and b.bid in (select r.value ->> 'bid' from jsonb_array_elements(p_rows) as r);

  insert into public.boundaries (city_id, bid, polygon, link_count, length_m, kind, rk4_length_m, alley_length_m, length_src, link_idx, link_box, link_rev)
  select p_city, r.value ->> 'bid', r.value -> 'polygon',
         coalesce((r.value ->> 'link_count')::int, 0), coalesce((r.value ->> 'length_m')::double precision, 0),
         coalesce(r.value ->> 'kind', b.kind, 'alley'),
         case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision end,
         case when jsonb_typeof(r.value -> 'alley_length_m') = 'number' then (r.value ->> 'alley_length_m')::double precision end,
         case when jsonb_typeof(r.value -> 'length_src') = 'string' then r.value ->> 'length_src' end,
         public.link_idx_of(r.value), public.link_box_of(r.value),
         case when public.link_idx_of(r.value) is not null then (select c.link_rev from public.cities as c where c.id = p_city) end
    from jsonb_array_elements(p_rows) as r
    left join public.boundaries as b on b.city_id = p_city and b.bid = r.value ->> 'bid'
  on conflict (city_id, bid) do update
    set polygon = excluded.polygon, link_count = excluded.link_count, length_m = excluded.length_m, kind = excluded.kind,
        rk4_length_m = excluded.rk4_length_m, alley_length_m = excluded.alley_length_m, length_src = excluded.length_src,
        link_idx = excluded.link_idx, link_box = excluded.link_box, link_rev = excluded.link_rev;

  return jsonb_build_object('inserted', v_total - v_existing, 'updated', v_existing);
end;
$$;

-- 20261110000100_attr_length.sql app_boundaries_insert_new 본문 + link_idx·link_box·출처 'links'.
create or replace function public.app_boundaries_insert_new(p_actor text, p_city bigint, p_rows jsonb)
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
  -- 56차: rk4·alley_length_m·length_src 검사(upsert와 같게)
  if exists (select 1 from jsonb_array_elements(p_rows) as r
              where case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision < 0
                         else jsonb_typeof(coalesce(r.value -> 'rk4_length_m', 'null')) <> 'null' end
                 or case when jsonb_typeof(r.value -> 'alley_length_m') = 'number' then (r.value ->> 'alley_length_m')::double precision < 0
                         else jsonb_typeof(coalesce(r.value -> 'alley_length_m', 'null')) <> 'null' end
                 or case when jsonb_typeof(r.value -> 'length_src') = 'string' then (r.value ->> 'length_src') not in ('attr', 'txt', 'geom', 'sumlen_legacy', 'links')
                         else jsonb_typeof(coalesce(r.value -> 'length_src', 'null')) <> 'null' end) then
    raise exception 'bad_request';
  end if;

  -- 63차: link_idx(메인 링크 묶음) = 0 이상 정수 배열 또는 null·없음, link_box = 숫자 4개 또는 null·없음(TS boundaryRowArg와 같은 이중 방어).
  if exists (select 1 from jsonb_array_elements(p_rows) as r where not public.link_cols_ok(r.value)) then
    raise exception 'bad_request';
  end if;

  insert into public.boundaries (city_id, bid, polygon, link_count, length_m, kind, rk4_length_m, alley_length_m, length_src, link_idx, link_box, link_rev)
  select p_city, n.bid, n.polygon, n.link_count, n.length_m, n.kind, n.rk4_length_m, n.alley_length_m, n.length_src, n.link_idx, n.link_box,
         case when n.link_idx is not null then (select c.link_rev from public.cities as c where c.id = p_city) end
    from (select distinct on (lower(r.value ->> 'bid'))
                 r.value ->> 'bid' as bid, r.value -> 'polygon' as polygon,
                 coalesce((r.value ->> 'link_count')::int, 0) as link_count,
                 coalesce((r.value ->> 'length_m')::double precision, 0) as length_m,
                 coalesce(r.value ->> 'kind', 'alley') as kind,
                 case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision end as rk4_length_m,
                 case when jsonb_typeof(r.value -> 'alley_length_m') = 'number' then (r.value ->> 'alley_length_m')::double precision end as alley_length_m,
                 case when jsonb_typeof(r.value -> 'length_src') = 'string' then r.value ->> 'length_src' end as length_src,
                 public.link_idx_of(r.value) as link_idx, public.link_box_of(r.value) as link_box
            from jsonb_array_elements(p_rows) with ordinality as r(value, n)
           order by lower(r.value ->> 'bid'), r.n) as n
   where not exists (select 1 from public.boundaries as b where b.city_id = p_city and lower(b.bid) = lower(n.bid))
  on conflict (city_id, bid) do nothing;
  get diagnostics v_inserted = row_count;

  return jsonb_build_object('inserted', v_inserted, 'skipped', v_total - v_inserted);
end;
$$;

-- 20261110000100_attr_length.sql app_boundaries_overwrite 본문 + link_idx·link_box·출처 'links'(쌓은 행 jsonb에서 — stage가 boundaryRowsArg로 검사).
create or replace function public.app_boundaries_overwrite(p_actor text, p_city bigint, p_kind text, p_token uuid, p_parts int, p_confirm text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
  v_done public.boundary_overwrites;
  v_total int;
  v_links int;
  v_bids text[];
  v_inserted int;
  v_result jsonb;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_kind is null or p_kind not in ('alley', 'main') or p_token is null or p_parts is null or p_parts < 1 then
    raise exception 'bad_request';
  end if;
  -- 도시 행 잠금(boundary_purge·rename·insert_new와 같은 순서: 도시 → 바운더리 → poly_revs)
  select name into v_name from public.cities where id = p_city for no key update;
  if not found then
    raise exception 'not_found';
  end if;
  if p_confirm is distinct from v_name and p_confirm is distinct from '덮어쓰기' then
    raise exception 'bad_request';
  end if;

  select * into v_done from public.boundary_overwrites where token = p_token;
  if found then
    if (v_done.city_id, v_done.kind) is distinct from (p_city, p_kind) then
      raise exception 'bad_request';
    end if;
    return v_done.result || jsonb_build_object('replay', true, 'old_set', v_done.old_set);
  end if;

  if (select count(*) from public.boundary_overwrite_parts
       where token = p_token and city_id = p_city and kind = p_kind and part < p_parts) <> p_parts
     or exists (select 1 from public.boundary_overwrite_parts where token = p_token and part >= p_parts) then
    raise exception 'conflict';
  end if;
  select coalesce(sum(jsonb_array_length(rows)), 0) into v_total from public.boundary_overwrite_parts where token = p_token;
  if v_total = 0 then
    raise exception 'bad_request';
  end if;

  select count(*) into v_links from public.counted_links where city_id = p_city and kind = p_kind;
  v_bids := public.boundary_purge(p_city,
    (select coalesce(array_agg(bid), '{}') from public.boundaries where city_id = p_city and kind = p_kind));
  delete from public.counted_links where city_id = p_city and kind = p_kind;

  insert into public.boundaries (city_id, bid, polygon, link_count, length_m, kind, rk4_length_m, alley_length_m, length_src, link_idx, link_box, link_rev)
  select p_city, n.bid, n.polygon, n.link_count, n.length_m, p_kind, n.rk4_length_m, n.alley_length_m, n.length_src, n.link_idx, n.link_box,
         case when n.link_idx is not null then (select c.link_rev from public.cities as c where c.id = p_city) end
    from (select distinct on (lower(r.value ->> 'bid'))
                 r.value ->> 'bid' as bid, r.value -> 'polygon' as polygon,
                 coalesce((r.value ->> 'link_count')::int, 0) as link_count,
                 coalesce((r.value ->> 'length_m')::double precision, 0) as length_m,
                 case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision end as rk4_length_m,
                 case when jsonb_typeof(r.value -> 'alley_length_m') = 'number' then (r.value ->> 'alley_length_m')::double precision end as alley_length_m,
                 case when jsonb_typeof(r.value -> 'length_src') = 'string' and (r.value ->> 'length_src') in ('attr', 'txt', 'geom', 'sumlen_legacy', 'links')
                      then r.value ->> 'length_src' end as length_src,
                 case when public.link_cols_ok(r.value) then public.link_idx_of(r.value) end as link_idx,
                 case when public.link_cols_ok(r.value) then public.link_box_of(r.value) end as link_box
            from public.boundary_overwrite_parts as p
            cross join lateral jsonb_array_elements(p.rows) with ordinality as r(value, n)
           where p.token = p_token
           order by lower(r.value ->> 'bid'), p.part, r.n) as n
   where not exists (select 1 from public.boundaries as b where b.city_id = p_city and lower(b.bid) = lower(n.bid))
  on conflict (city_id, bid) do nothing;
  get diagnostics v_inserted = row_count;

  perform public.poly_rev_bump(p_city); -- 트리거도 올리지만 화면이 다시 받게 확실히
  -- bids = 지운 bid(웹훅 boundaries.changed deleted — 16차 delete_kind와 같이)
  v_result := jsonb_build_object('deleted', cardinality(v_bids), 'inserted', v_inserted, 'skipped', v_total - v_inserted,
                                 'counted_links', v_links, 'bids', to_jsonb(v_bids));
  insert into public.boundary_overwrites (token, city_id, kind, result) values (p_token, p_city, p_kind, v_result);
  delete from public.boundary_overwrite_parts where token = p_token;
  return v_result || jsonb_build_object('replay', false, 'old_set', false);
end;
$$;

-- 20261110000100_attr_length.sql app_boundaries_attr_length 본문 + link_idx·link_box·link_count(주면 메인 링크 묶음 — 링크·연장만 바꿈).
create or replace function public.app_boundaries_attr_length(p_actor text, p_city bigint, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_out jsonb;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  perform 1 from public.cities where id = p_city for no key update; -- insert_new·rename과 같은 도시 행 잠금
  if not found then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array'
     or exists (select 1 from jsonb_array_elements(p_rows) as r
                 where jsonb_typeof(r.value -> 'bid') is distinct from 'string'
                    or jsonb_typeof(r.value -> 'length_m') is distinct from 'number'
                    or (r.value ->> 'length_m')::double precision <= 0
                    or case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision < 0
                            else jsonb_typeof(coalesce(r.value -> 'rk4_length_m', 'null')) <> 'null' end
                    or case when jsonb_typeof(r.value -> 'alley_length_m') = 'number' then (r.value ->> 'alley_length_m')::double precision < 0
                            else jsonb_typeof(coalesce(r.value -> 'alley_length_m', 'null')) <> 'null' end
                    or not public.link_cols_ok(r.value)
                    or case when jsonb_typeof(r.value -> 'link_count') = 'number' then (r.value ->> 'link_count')::numeric < 0
                            else jsonb_typeof(coalesce(r.value -> 'link_count', 'null')) <> 'null' end)
     or (select count(distinct r.value ->> 'bid') from jsonb_array_elements(p_rows) as r) <> jsonb_array_length(p_rows) then
    raise exception 'bad_request';
  end if;

  with x as (
    select b.bid, b.length_m as before_m, (r.value ->> 'length_m')::double precision as len,
           case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision end as rk4,
           case when jsonb_typeof(r.value -> 'alley_length_m') = 'number' then (r.value ->> 'alley_length_m')::double precision end as alley,
           public.link_idx_of(r.value) as links, public.link_box_of(r.value) as box,
           case when jsonb_typeof(r.value -> 'link_count') = 'number' then (r.value ->> 'link_count')::int end as n
      from jsonb_array_elements(p_rows) as r
      join public.boundaries as b on b.city_id = p_city and b.bid = r.value ->> 'bid'
  ), u as (
    update public.boundaries as b
       set length_m = x.len, rk4_length_m = x.rk4, alley_length_m = x.alley,
           -- 63차: link_idx를 주면(메인 링크 묶음 [추가]) 링크·연장·범위도 바꾼다 — 출처 'links', 폴리곤·진행은 그대로
           length_src = case when x.links is null then 'attr' else 'links' end,
           link_idx = coalesce(x.links, b.link_idx),
           link_box = case when x.links is null then b.link_box else x.box end,
           link_rev = case when x.links is null then b.link_rev else (select c.link_rev from public.cities as c where c.id = p_city) end,
           link_count = case when x.links is null then b.link_count else coalesce(x.n, cardinality(x.links)) end
      from x
     where b.city_id = p_city and b.bid = x.bid
    returning x.before_m, x.len
  )
  select jsonb_build_object('updated', count(*), 'before_m', coalesce(sum(before_m), 0), 'after_m', coalesce(sum(len), 0)) into v_out from u;
  return v_out;
end;
$$;

-- 20261110000100_attr_length.sql app_dashboard 본문 + 바운더리 link_idx·link_box.
create or replace function public.app_dashboard(p_actor text, p_city_id bigint, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_cities jsonb;
  v_city public.cities;
  v_deadline jsonb;
  v_assign_defaults jsonb;
  v_last_run jsonb;
begin
  v_me := public.app_me(p_actor);

  v_cities := coalesce(
    (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c),
    '[]'::jsonb);
  v_deadline := coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb);
  -- 오류·경고 글은 관리자에게만(조사자는 상태·날짜·끝난 시각만).
  v_last_run := (select jsonb_build_object('id', r.id, 'day', r.day, 'status', r.status, 'reason', r.reason,
                                           'finished_at', r.finished_at, 'requested_at', r.requested_at)
                        || case when public.is_admin(p_actor)
                                then jsonb_build_object('warnings', r.warnings, 'error', r.error) else '{}'::jsonb end
                   from public.compute_runs as r order by r.id desc limit 1);

  if p_city_id is not null then
    select * into v_city from public.cities as c where c.id = p_city_id;
    if not found then
      raise exception 'not_found';
    end if;
  else
    select * into v_city from public.cities as c order by c.id limit 1;
  end if;

  if v_city.id is null then
    return jsonb_build_object(
      'me', v_me, 'cities', v_cities, 'city_id', null::bigint, 'today', p_today, 'deadline', v_deadline,
      'last_processed_day', null::date, 'total_m', null::double precision, 'total_src', null::text,
      'assign_defaults', null::jsonb, 'sheet_imported_at', null::timestamptz,
      'period_from', null::date, 'period_to', null::date, 'main_period_from', null::date, 'main_period_to', null::date,
      'last_assign', jsonb_build_object('main', null::jsonb, 'alley', null::jsonb), 'locals', '[]'::jsonb, 'main_road_k', null::jsonb,
      'main_calc', null::text, 'last_run', v_last_run,
      'surveyors', '[]'::jsonb, 'submissions', '[]'::jsonb,
      'boundaries', '[]'::jsonb, 'daily', '[]'::jsonb, 'daily_done', '[]'::jsonb)
      || jsonb_build_object('holidays', public.holidays_value())
      || case when public.is_admin(p_actor)
              then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
              else '{}'::jsonb end;
  end if;

  v_assign_defaults := (select r.params from public.assign_runs as r where r.city_id = v_city.id order by r.id desc limit 1);

  return jsonb_build_object(
    'me', v_me,
    'cities', v_cities,
    'city_id', v_city.id,
    'today', p_today,
    'deadline', v_deadline,
    'last_processed_day', v_city.last_processed_day,
    'total_m', v_city.total_m,
    'total_src', v_city.total_src,
    'assign_defaults', v_assign_defaults,
    'sheet_imported_at', v_city.sheet_imported_at,
    'period_from', v_city.period_from,
    'period_to', v_city.period_to,
    'main_period_from', v_city.main_period_from,
    'main_period_to', v_city.main_period_to,
    'last_assign', jsonb_build_object(
      'main', (select r.params from public.assign_runs as r where r.city_id = v_city.id and r.undone_at is null
                 and (r.items -> 0 ->> 'bid') like 'M-%' order by r.id desc limit 1),
      'alley', (select r.params from public.assign_runs as r where r.city_id = v_city.id and r.undone_at is null
                  and (r.items -> 0 ->> 'bid') not like 'M-%' order by r.id desc limit 1)),
    'locals', to_jsonb(v_city.locals),
    'main_road_k', to_jsonb(v_city.main_road_k),
    'main_calc', v_city.main_calc,
    'last_run', v_last_run,
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor and not u.hidden),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_today
           and not exists (select 1 from public.users as h where h.name = s.name and h.hidden)),
      '[]'::jsonb),
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'bid', b.bid, 'kind', b.kind, 'week', b.week, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
          'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m_shown, 'manual_done', b.manual_done,
        'status_by_hand', b.status_by_hand,
          'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
          'note', b.note,
          'field_done', b.field_done, 'field_done_by', b.field_done_by, 'field_done_at', b.field_done_at,
          'assignee_field', b.assignee_field,
          'video_note', b.video_note, 'video_note_by', b.video_note_by, 'video_note_at', b.video_note_at,
          'video_done', b.video_done, 'video_done_at', b.video_done_at, 'video_done_by', b.video_done_by,
          'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m, 'rk4_length_m', b.rk4_length_m, 'alley_length_m', b.alley_length_m, 'length_src', b.length_src,
          'link_idx', b.link_idx, 'link_box', b.link_box) order by b.bid collate "C")
         from public.v_boundaries as b where b.city_id = v_city.id),
      '[]'::jsonb),
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.day desc, d.name collate "C")
         from public.daily_km as d where d.city_id = v_city.id),
      '[]'::jsonb),
    'daily_done', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'done_m', d.done_m, 'done_boundaries', d.done_boundaries,
                        'main_m', d.main_m, 'rk4_m', d.rk4_m, 'alley_m', d.alley_m)
                        order by d.day desc, d.name collate "C")
         from public.daily_done as d where d.city_id = v_city.id and d.day > p_today - 14 and d.day <= p_today),
      '[]'::jsonb)
  ) || jsonb_build_object('holidays', public.holidays_value())
    -- 49차 리뷰 I2: 러너가 계산하는 도시(시트 전용 아님 + 도로망 있음)만 RK4 총 연장이 생긴다 — 아니면 화면이 '—'(계산 전 아님)
    || jsonb_build_object('rk4_ready', not v_city.sheet_only and v_city.network_md5 is not null)
    || jsonb_build_object('link_stale_main', public.link_stale_count(v_city.id)) -- 63차: 옛 링크 기준 메인 링크 묶음 수
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261110000100_attr_length.sql app_dashboard_light 본문 + 바운더리 link_idx·link_box(60초 새로고침도 — 폴리곤 보관본(poly_rev)엔 안 든다).
create or replace function public.app_dashboard_light(p_actor text, p_city_id bigint, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_cities jsonb;
  v_city public.cities;
  v_deadline jsonb;
  v_assign_defaults jsonb;
  v_last_run jsonb;
begin
  v_me := public.app_me(p_actor);

  v_cities := coalesce(
    (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c),
    '[]'::jsonb);
  v_deadline := coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb);
  -- 오류·경고 글은 관리자에게만(조사자는 상태·날짜·끝난 시각만).
  v_last_run := (select jsonb_build_object('id', r.id, 'day', r.day, 'status', r.status, 'reason', r.reason,
                                           'finished_at', r.finished_at, 'requested_at', r.requested_at)
                        || case when public.is_admin(p_actor)
                                then jsonb_build_object('warnings', r.warnings, 'error', r.error) else '{}'::jsonb end
                   from public.compute_runs as r order by r.id desc limit 1);

  if p_city_id is not null then
    select * into v_city from public.cities as c where c.id = p_city_id;
    if not found then
      raise exception 'not_found';
    end if;
  else
    select * into v_city from public.cities as c order by c.id limit 1;
  end if;

  if v_city.id is null then
    return jsonb_build_object(
      'me', v_me, 'cities', v_cities, 'city_id', null::bigint, 'today', p_today, 'deadline', v_deadline,
      'last_processed_day', null::date, 'total_m', null::double precision, 'total_src', null::text,
      'assign_defaults', null::jsonb, 'sheet_imported_at', null::timestamptz,
      'period_from', null::date, 'period_to', null::date, 'main_period_from', null::date, 'main_period_to', null::date,
      'last_assign', jsonb_build_object('main', null::jsonb, 'alley', null::jsonb), 'locals', '[]'::jsonb, 'main_road_k', null::jsonb,
      'main_calc', null::text, 'last_run', v_last_run,
      'surveyors', '[]'::jsonb, 'submissions', '[]'::jsonb,
      'boundaries', '[]'::jsonb, 'daily', '[]'::jsonb, 'daily_done', '[]'::jsonb)
      || jsonb_build_object('holidays', public.holidays_value())
      || case when public.is_admin(p_actor)
              then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
              else '{}'::jsonb end;
  end if;

  v_assign_defaults := (select r.params from public.assign_runs as r where r.city_id = v_city.id order by r.id desc limit 1);

  return jsonb_build_object(
    'me', v_me,
    'cities', v_cities,
    'city_id', v_city.id,
    'today', p_today,
    'deadline', v_deadline,
    'last_processed_day', v_city.last_processed_day,
    'total_m', v_city.total_m,
    'total_src', v_city.total_src,
    'assign_defaults', v_assign_defaults,
    'sheet_imported_at', v_city.sheet_imported_at,
    'period_from', v_city.period_from,
    'period_to', v_city.period_to,
    'main_period_from', v_city.main_period_from,
    'main_period_to', v_city.main_period_to,
    'last_assign', jsonb_build_object(
      'main', (select r.params from public.assign_runs as r where r.city_id = v_city.id and r.undone_at is null
                 and (r.items -> 0 ->> 'bid') like 'M-%' order by r.id desc limit 1),
      'alley', (select r.params from public.assign_runs as r where r.city_id = v_city.id and r.undone_at is null
                  and (r.items -> 0 ->> 'bid') not like 'M-%' order by r.id desc limit 1)),
    'locals', to_jsonb(v_city.locals),
    'main_road_k', to_jsonb(v_city.main_road_k),
    'main_calc', v_city.main_calc,
    'last_run', v_last_run,
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor and not u.hidden),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_today
           and not exists (select 1 from public.users as h where h.name = s.name and h.hidden)),
      '[]'::jsonb),
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'bid', b.bid, 'kind', b.kind, 'week', b.week, 'link_count', b.link_count, 'length_m', b.length_m,
          'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m_shown, 'manual_done', b.manual_done,
        'status_by_hand', b.status_by_hand,
          'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
          'note', b.note,
          'field_done', b.field_done, 'field_done_by', b.field_done_by, 'field_done_at', b.field_done_at,
          'assignee_field', b.assignee_field,
          'video_note', b.video_note, 'video_note_by', b.video_note_by, 'video_note_at', b.video_note_at,
          'video_done', b.video_done, 'video_done_at', b.video_done_at, 'video_done_by', b.video_done_by,
          'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m, 'rk4_length_m', b.rk4_length_m, 'alley_length_m', b.alley_length_m, 'length_src', b.length_src,
          'link_idx', b.link_idx, 'link_box', b.link_box) order by b.bid collate "C")
         from public.v_boundaries as b where b.city_id = v_city.id),
      '[]'::jsonb),
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.day desc, d.name collate "C")
         from public.daily_km as d where d.city_id = v_city.id),
      '[]'::jsonb),
    'daily_done', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'done_m', d.done_m, 'done_boundaries', d.done_boundaries,
                        'main_m', d.main_m, 'rk4_m', d.rk4_m, 'alley_m', d.alley_m)
                        order by d.day desc, d.name collate "C")
         from public.daily_done as d where d.city_id = v_city.id and d.day > p_today - 14 and d.day <= p_today),
      '[]'::jsonb)
  ) || jsonb_build_object('holidays', public.holidays_value())
    -- 49차 리뷰 I2: 러너가 계산하는 도시(시트 전용 아님 + 도로망 있음)만 RK4 총 연장이 생긴다 — 아니면 화면이 '—'(계산 전 아님)
    || jsonb_build_object('rk4_ready', not v_city.sheet_only and v_city.network_md5 is not null)
    || jsonb_build_object('link_stale_main', public.link_stale_count(v_city.id)) -- 63차: 옛 링크 기준 메인 링크 묶음 수
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261110000100_attr_length.sql app_boundary_row 본문 + link_idx·link_box.
create or replace function public.app_boundary_row(p_city bigint, p_bid text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  return (
    select jsonb_build_object(
        'bid', b.bid, 'kind', b.kind, 'week', b.week, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
        'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m_shown, 'manual_done', b.manual_done,
        'status_by_hand', b.status_by_hand,
        'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
        'note', b.note,
          'field_done', b.field_done, 'field_done_by', b.field_done_by, 'field_done_at', b.field_done_at,
          'assignee_field', b.assignee_field,
          'video_note', b.video_note, 'video_note_by', b.video_note_by, 'video_note_at', b.video_note_at,
          'video_done', b.video_done, 'video_done_at', b.video_done_at, 'video_done_by', b.video_done_by,
          'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m, 'rk4_length_m', b.rk4_length_m, 'alley_length_m', b.alley_length_m, 'length_src', b.length_src,
          'link_idx', b.link_idx, 'link_box', b.link_box)
      from public.v_boundaries as b
     where b.city_id = p_city and b.bid = p_bid
  );
end;
$$;

-- 20261107000200_rk4_field.sql compute_targets 본문 + 바운더리 link_idx(엔진: 메인 링크 묶음 = 목록 그대로).
create or replace function public.compute_targets(p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_day is null then
    raise exception 'bad_request';
  end if;

  return jsonb_build_object(
    'cities', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'id', c.id, 'name', c.name, 'main_road_k', to_jsonb(c.main_road_k), 'main_calc', c.main_calc,
          'network_md5', c.network_md5,
          'boundaries', coalesce(
            (select jsonb_agg(jsonb_build_object(
                'bid', b.bid, 'kind', b.kind, 'polygon', b.polygon, 'length_m', b.length_m,
                'status_auto', b.status_auto, 'start_auto', b.start_auto, 'end_auto', b.end_auto,
                'manual_done', public.manual_done_day(b) is not null,
                'manual_day', public.manual_done_day(b), 'assignee', b.assignee,
                'done_m', b.done_m, 'done_rk4_m', b.done_rk4_m, 'field', public.is_field(b.assignee),
                'field_done', b.field_done, 'field_off', b.field_done_manual_off, 'link_idx', b.link_idx,
                'link_stale', b.link_idx is not null and b.link_rev is distinct from c.link_rev,
                'frozen', public.eff_status(b) = '완료' and not (b.status_auto = '완료' and b.done_auto_day = p_day)
                          and public.manual_done_day(b) is distinct from p_day) order by b.bid collate "C")
               from public.boundaries as b where b.city_id = c.id),
            '[]'::jsonb)) order by c.id)
         from public.cities as c),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state) order by s.name collate "C")
         from public.submissions as s where s.day = p_day),
      '[]'::jsonb),
    'counted', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'city_id', k.city_id, 'kind', k.kind, 'link_idx', k.link_idx, 'bid', k.bid, 'first_day', k.first_day,
          'reason', k.reason)
          order by k.city_id, k.kind, k.link_idx)
         from public.counted_links as k where k.first_day <> p_day),
      '[]'::jsonb),
    'frozen_counted', coalesce(
      (select jsonb_agg(jsonb_build_object('city_id', k.city_id, 'kind', k.kind, 'link_idx', k.link_idx, 'bid', k.bid,
                                           'name', k.name) order by k.city_id, k.kind, k.link_idx)
         from public.counted_links as k join public.boundaries as b on b.city_id = k.city_id and b.bid = k.bid
        where k.first_day = p_day and public.eff_status(b) = '완료'
          and not (b.status_auto = '완료' and b.done_auto_day = p_day) and public.manual_done_day(b) is distinct from p_day),
      '[]'::jsonb));
end;
$$;
