-- 6차 D: 구글 시트에서 현황만 가져와 만드는 도시(리야드 1차·2차처럼 조사가 끝난 도시). 바운더리 SHP·KSA 도로망이
-- 없어 폴리곤 없이 bid·연장만 저장한다.
--   cities.sheet_only — 이 도시는 지도 없이 시트로만 만든 도시. 지도 카드가 안내 문구를 보이고, 매일 계산
--                       (compute_targets)에서 빠진다(도로망이 없으니 "KSA 도로망 없음" 경고도 안 나고, 계산이
--                       시트 탭을 덮어쓰지도 않는다).
--   app_sheet_city_boundaries — 폴리곤 없는(빈 배열) 바운더리 저장은 이 길로만. 지도 있는 바운더리가 이미 있는
--                       도시엔 conflict(지도 도시를 시트 도시로 바꾸지 않는다).
-- 상태·조사자·날짜·비고·일일 거리는 기존 app_sheet_import가 그대로 넣는다(마지막 행동 규칙·검사를 한 곳에).

alter table public.cities add column sheet_only boolean not null default false;

create function public.app_sheet_city_boundaries(p_actor text, p_city bigint, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_city public.cities;
  v_total int;
  v_existing int;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select * into v_city from public.cities where id = p_city for update;
  if not found then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'bad_request';
  end if;
  -- TS sheetCityRowsArg와 같은 이중 방어: bid 1~60자 문자열, length_m 0 이상 숫자, bid 중복 없음.
  if exists (select 1 from jsonb_array_elements(p_rows) as r
              where case when jsonb_typeof(r.value -> 'bid') = 'string' and jsonb_typeof(r.value -> 'length_m') = 'number'
                         then length(r.value ->> 'bid') not between 1 and 60 or (r.value ->> 'length_m')::double precision < 0
                         else true end)
     or (select count(distinct r.value ->> 'bid') from jsonb_array_elements(p_rows) as r) <> jsonb_array_length(p_rows) then
    raise exception 'bad_request';
  end if;

  if not v_city.sheet_only then
    if exists (select 1 from public.boundaries as b
                where b.city_id = p_city and jsonb_array_length(b.polygon) > 0) then
      raise exception 'conflict';
    end if;
    update public.cities set sheet_only = true where id = p_city;
  end if;

  v_total := jsonb_array_length(p_rows);
  select count(*) into v_existing
    from public.boundaries as b
   where b.city_id = p_city
     and b.bid in (select r.value ->> 'bid' from jsonb_array_elements(p_rows) as r);

  -- kind는 bid 접두어로('M-' ⇔ main — app_boundaries_upsert의 규칙과 같게). 기존 행은 연장만 바꾼다(상태 등은 그대로).
  insert into public.boundaries (city_id, bid, polygon, link_count, length_m, kind)
  select p_city, r.value ->> 'bid', '[]'::jsonb, 0, (r.value ->> 'length_m')::double precision,
         case when (r.value ->> 'bid') like 'M-%' then 'main' else 'alley' end
    from jsonb_array_elements(p_rows) as r
  on conflict (city_id, bid) do update set length_m = excluded.length_m;

  return jsonb_build_object('inserted', v_total - v_existing, 'updated', v_existing);
end;
$$;

revoke all on function public.app_sheet_city_boundaries(text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.app_sheet_city_boundaries(text, bigint, jsonb) to service_role;

-- sheet_only 도시 id 목록(오름차순). 다른 함수(compute_targets·app_dashboard)는 다른 브랜치가 다시 정의하므로 여기서
-- 건드리지 않고 이 작은 함수로 따로 준다 — 계산 러너(ci/compute.py)는 이 도시들을 건너뛰고(도로망 없음 경고도 없이,
-- 시트 탭도 안 씀), 화면(action sheet_only_cities, 로그인한 사람)은 지도 카드 문구·탭 메뉴에 쓴다.
create function public.sheet_only_city_ids()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(c.id order by c.id), '[]'::jsonb) from public.cities as c where c.sheet_only;
$$;

revoke all on function public.sheet_only_city_ids() from public, anon, authenticated;
grant execute on function public.sheet_only_city_ids() to service_role;

-- 앱에 없는(또는 비활성) 시트 이름 — 끝난 도시라 떠난 조사자도 누가 조사했는지 남긴다. 화면이 먼저 그 이름들을
-- 비활성 조사자로 만들고(app_user_save create-only, 쓸 수 없는 pin_entry), app_sheet_import가 is_surveyor(활성만)로
-- 건너뛴 배정·일일 거리를 이 함수가 채운다. sheet_only 도시에만, 비활성 조사자(is_surveyor and not active)인 이름만 —
-- 활성 조사자는 app_sheet_import가 이미 넣었고, 그 밖의 이름은 조용히 건너뛴다(skipped로 센다).
create function public.app_sheet_city_inactive(p_actor text, p_city bigint, p_rows jsonb, p_daily jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_assigned int := 0;
  v_daily int := 0;
  v_skipped int := 0;
  v_row record;
  v_day record;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if not (select sheet_only from public.cities where id = p_city) then
    raise exception 'conflict';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_typeof(p_daily) is distinct from 'array' then
    raise exception 'bad_request';
  end if;

  for v_row in select * from jsonb_to_recordset(p_rows) as x(bid text, assignee text) loop
    if exists (select 1 from public.users as u where u.name = v_row.assignee and u.is_surveyor and not u.active) then
      update public.boundaries set assignee = v_row.assignee where city_id = p_city and bid = v_row.bid;
      if found then v_assigned := v_assigned + 1; else v_skipped := v_skipped + 1; end if;
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  for v_day in select * from jsonb_to_recordset(p_daily) as x(day date, name text, km double precision) loop
    if exists (select 1 from public.users as u where u.name = v_day.name and u.is_surveyor and not u.active) then
      insert into public.daily_km (city_id, day, name, km, source)
      values (p_city, v_day.day, v_day.name, v_day.km, '시트')
      on conflict (city_id, day, name) do update set km = excluded.km, source = excluded.source;
      v_daily := v_daily + 1;
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  return jsonb_build_object('assigned', v_assigned, 'daily', v_daily, 'skipped', v_skipped);
end;
$$;

revoke all on function public.app_sheet_city_inactive(text, bigint, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.app_sheet_city_inactive(text, bigint, jsonb, jsonb) to service_role;
