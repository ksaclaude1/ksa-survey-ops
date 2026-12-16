-- 도시 추가 + 바운더리 저장(가져오기/재가져오기) + 도시 총 연장. Drive 폴더 생성은 TS 액션
-- (actions/app.ts city_create)이 app_city_create 뒤에 한다 — ensurePath라 멱등(이미 있으면 그대로).

-- 같은 이름이 있으면 새로 안 만들고 그 id를 돌려준다(existed:true) — TS가 이 결과로 Drive 폴더를 만든다.
-- on conflict: 동시에 같은 이름을 넣는 두 요청이 겹쳐도 하나만 만들고 나머지는 그 id를 본다.
create function public.app_city_create(p_actor text, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id bigint;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;

  select id into v_id from public.cities where name = p_name;
  if found then
    return jsonb_build_object('id', v_id, 'existed', true);
  end if;

  insert into public.cities (name) values (p_name)
  on conflict (name) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from public.cities where name = p_name;
  end if;

  return jsonb_build_object('id', v_id, 'existed', false);
end;
$$;

-- assets.ts(asset_sessions)가 Drive 경로에 쓸 도시 이름을 얻는 데 쓴다 — 권한·존재 확인을 SQL에서 한 번에
-- (asset_sessions은 boundaries를 안 건드리니 app_boundaries_upsert처럼 자체 권한 검사를 겸할 다른 함수가 없다).
create function public.app_city_name(p_actor text, p_city bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;

  select name into v_name from public.cities where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;

  return jsonb_build_object('name', v_name);
end;
$$;

-- 바운더리 저장(가져오기/재가져오기). 기존 행은 polygon·link_count·length_m만 바꾸고 배정·상태·날짜·비고는
-- 그대로 둔다(설계서 §6) — update 절에 그 컬럼들을 적지 않는 것으로 충분. 행 개수 상한(200)은 TS가 413으로
-- 막는다(db.ts는 'too_large'를 모른다, globals.md) — 여기선 모양만 본다.
create function public.app_boundaries_upsert(p_actor text, p_city bigint, p_rows jsonb)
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

  select count(*) into v_existing
    from public.boundaries as b
   where b.city_id = p_city
     and b.bid in (select r.value ->> 'bid' from jsonb_array_elements(p_rows) as r);

  insert into public.boundaries (city_id, bid, polygon, link_count, length_m)
  select p_city, r.value ->> 'bid', r.value -> 'polygon',
         coalesce((r.value ->> 'link_count')::int, 0), coalesce((r.value ->> 'length_m')::double precision, 0)
    from jsonb_array_elements(p_rows) as r
  on conflict (city_id, bid) do update
    set polygon = excluded.polygon, link_count = excluded.link_count, length_m = excluded.length_m;

  return jsonb_build_object('inserted', v_total - v_existing, 'updated', v_existing);
end;
$$;

-- 없는 bid는 무시 — 센 수는 실제로 지운 행 수.
create function public.app_boundaries_delete(p_actor text, p_city bigint, p_bids jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted int;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if jsonb_typeof(p_bids) is distinct from 'array' then
    raise exception 'bad_request';
  end if;

  delete from public.boundaries as b
   where b.city_id = p_city
     and b.bid in (select jsonb_array_elements_text(p_bids));
  get diagnostics v_deleted = row_count;

  return jsonb_build_object('deleted', v_deleted);
end;
$$;

-- 도시 총 연장(메시 3x3 로컬셀 합 또는 시트 합산 — Task 4 Ruling R8). p_total_m = null이면 해제(총 연장·출처 둘 다 비움).
alter table public.cities
  add column total_m double precision,
  add column total_src text check (total_src in ('메시', '시트'));

create function public.app_city_set_total(p_actor text, p_city bigint, p_total_m double precision, p_src text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_src text;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if p_total_m is not null and p_total_m < 0 then
    raise exception 'bad_request';
  end if;
  if p_total_m is not null and p_src not in ('메시', '시트') then
    raise exception 'bad_request';
  end if;

  v_src := case when p_total_m is null then null else p_src end;
  update public.cities set total_m = p_total_m, total_src = v_src where id = p_city;

  return jsonb_build_object('total_m', p_total_m, 'total_src', v_src);
end;
$$;

-- app_dashboard 확장: total_m·total_src 추가. 20261103000200_core.sql은 고치지 않고 여기서 create or replace
-- 한다(Ruling R1) — 같은 함수 객체(이름+인자형이 같음)라 revoke/grant는 그대로 유지된다.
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
begin
  v_me := public.app_me(p_actor);

  v_cities := coalesce(
    (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c),
    '[]'::jsonb);
  v_deadline := coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb);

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
      'surveyors', '[]'::jsonb, 'submissions', '[]'::jsonb,
      'boundaries', '[]'::jsonb, 'daily', '[]'::jsonb);
  end if;

  return jsonb_build_object(
    'me', v_me,
    'cities', v_cities,
    'city_id', v_city.id,
    'today', p_today,
    'deadline', v_deadline,
    'last_processed_day', v_city.last_processed_day,
    'total_m', v_city.total_m,
    'total_src', v_city.total_src,
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_today),
      '[]'::jsonb),
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'bid', b.bid, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
          'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m, 'manual_done', b.manual_done,
          'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
          'note', b.note) order by b.bid collate "C")
         from public.v_boundaries as b where b.city_id = v_city.id),
      '[]'::jsonb),
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.day desc, d.name collate "C")
         from public.daily_km as d where d.city_id = v_city.id),
      '[]'::jsonb)
  );
end;
$$;

revoke all on function public.app_city_create(text, text) from public, anon, authenticated;
revoke all on function public.app_city_name(text, bigint) from public, anon, authenticated;
revoke all on function public.app_boundaries_upsert(text, bigint, jsonb) from public, anon, authenticated;
revoke all on function public.app_boundaries_delete(text, bigint, jsonb) from public, anon, authenticated;
revoke all on function public.app_city_set_total(text, bigint, double precision, text) from public, anon, authenticated;
grant execute on function public.app_city_create(text, text) to service_role;
grant execute on function public.app_city_name(text, bigint) to service_role;
grant execute on function public.app_boundaries_upsert(text, bigint, jsonb) to service_role;
grant execute on function public.app_boundaries_delete(text, bigint, jsonb) to service_role;
grant execute on function public.app_city_set_total(text, bigint, double precision, text) to service_role;
