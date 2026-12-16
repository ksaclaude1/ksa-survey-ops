-- 메인도로·골목길 1단계: DB 자리(설계서 docs/superpowers/specs/2026-11-04-main-road-design.md 데이터·추가 결정).
-- 앞 마이그레이션은 고치지 않고 create or replace한다(Ruling R1) — 같은 함수 객체라 revoke/grant는 그대로 유지된다.

-- kind: 골목길(기존 바운더리 SHP) / 메인도로(3x3 메시 칸). PK (city_id, bid)는 그대로 — 메인 칸 bid는 'M-' + 메시 id
-- 숫자(예: 메시 (9978, 7170, 14) → 'M-9978-7170-14')라 골목 bid와 겹치지 않는다. week: 자동 배분 주차(1부터).
alter table public.boundaries
  add column kind text not null default 'alley' check (kind in ('alley', 'main')),
  add column week int check (week >= 1);

-- 메인도로로 볼 ROAD_K(1~9, 1개 이상, 중복 없음 — app_city_set_main_road_k가 본다).
alter table public.cities add column main_road_k int[] not null default '{1,2,3}';

-- v_boundaries는 b.*를 만들 때 컬럼 목록이 굳어 kind·week가 안 보인다. create or replace view는 새 컬럼을 끝에만
-- 붙일 수 있는데 b.*는 중간에 끼우므로 지우고 다시 만든다(plpgsql 함수 본문은 뷰 의존성을 안 잡아 drop이 된다).
drop view public.v_boundaries;
create view public.v_boundaries as
select
  b.*,
  case when b.manual_done then '완료' else b.status_auto end as status,
  coalesce(b.start_manual, b.start_auto) as start_date,
  case when b.start_manual is not null then '수정됨' else b.start_flag end as start_kind,
  coalesce(b.end_manual, b.end_auto) as end_date,
  case when b.end_manual is not null then '수정됨' else b.end_flag end as end_kind
from public.boundaries as b;

revoke all on public.v_boundaries from public, anon, authenticated;

-- app_dashboard의 boundaries 항목과 같은 모양 — kind·week를 더한다(20261103000300_edits.sql 본문 + 두 키).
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
        'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m, 'manual_done', b.manual_done,
        'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
        'note', b.note)
      from public.v_boundaries as b
     where b.city_id = p_city and b.bid = p_bid
  );
end;
$$;

-- 바운더리 저장(20261103000500_import.sql + kind). 행의 kind는 선택: 주면 그 값, 안 주면 기존 행은 기존 kind를,
-- 새 행은 'alley'. 실제 kind와 bid 접두어가 맞아야 한다 — 'M-'로 시작 ⇔ main(골목 bid가 메인 칸 이름 공간을
-- 침범하지 않게, 반대도). 틀린 kind 값·접두어 불일치는 bad_request(check 위반 500이 나기 전에).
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

  insert into public.boundaries (city_id, bid, polygon, link_count, length_m, kind)
  select p_city, r.value ->> 'bid', r.value -> 'polygon',
         coalesce((r.value ->> 'link_count')::int, 0), coalesce((r.value ->> 'length_m')::double precision, 0),
         coalesce(r.value ->> 'kind', b.kind, 'alley')
    from jsonb_array_elements(p_rows) as r
    left join public.boundaries as b on b.city_id = p_city and b.bid = r.value ->> 'bid'
  on conflict (city_id, bid) do update
    set polygon = excluded.polygon, link_count = excluded.link_count, length_m = excluded.length_m, kind = excluded.kind;

  return jsonb_build_object('inserted', v_total - v_existing, 'updated', v_existing);
end;
$$;

-- 메인도로 ROAD_K 바꾸기. 관리자만. 1~9, 1개 이상, null·중복 없음(TS roadKArg와 같은 이중 방어). 오름차순으로 저장.
create function public.app_city_set_main_road_k(p_actor text, p_city bigint, p_road_k int[])
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_k int[];
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if p_road_k is null or cardinality(p_road_k) < 1
     or exists (select 1 from unnest(p_road_k) as x where x is null or x not between 1 and 9)
     or (select count(distinct x) from unnest(p_road_k) as x) <> cardinality(p_road_k) then
    raise exception 'bad_request';
  end if;

  v_k := array(select x from unnest(p_road_k) as x order by x);
  update public.cities set main_road_k = v_k where id = p_city;

  return jsonb_build_object('main_road_k', to_jsonb(v_k));
end;
$$;

revoke all on function public.app_city_set_main_road_k(text, bigint, int[]) from public, anon, authenticated;
grant execute on function public.app_city_set_main_road_k(text, bigint, int[]) to service_role;

-- 자동 배분 확정(20261103001100_final_fixes.sql + week·kind). items에 week(선택, 1 이상 — TS가 모양을 본다)가 있으면
-- assignee와 같이 boundaries.week에 쓴다(없으면 null — 이 배분엔 주차가 없다). 한 번의 확정은 한 종류만(전부 골목
-- 또는 전부 메인) — 섞이면 bad_request. prev 항목은 {assignee, week} 객체(되돌리기가 둘 다 복원). 잠금은 bid 순서.
create or replace function public.app_assign_apply(p_actor text, p_city bigint, p_items jsonb, p_params jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item record;
  v_row public.boundaries;
  v_status text;
  v_kind text;
  v_prev jsonb := '{}'::jsonb;
  v_run_id bigint;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_typeof(p_params) is distinct from 'object' then
    raise exception 'bad_request';
  end if;

  for v_item in select * from jsonb_to_recordset(p_items) as x(bid text, name text) order by x.bid loop
    select * into v_row from public.boundaries where city_id = p_city and bid = v_item.bid for update;
    if not found then
      raise exception 'stale';
    end if;
    if v_kind is null then
      v_kind := v_row.kind;
    elsif v_kind <> v_row.kind then
      raise exception 'bad_request';
    end if;
    v_status := case when v_row.manual_done then '완료' else v_row.status_auto end;
    if v_status <> '진행예정' or not public.is_surveyor(v_item.name) then
      raise exception 'stale';
    end if;
    v_prev := v_prev || jsonb_build_object(v_item.bid, jsonb_build_object('assignee', v_row.assignee, 'week', v_row.week));
  end loop;

  update public.boundaries as b set assignee = x.name, week = x.week
    from jsonb_to_recordset(p_items) as x(bid text, name text, week int)
   where b.city_id = p_city and b.bid = x.bid;

  insert into public.assign_runs (city_id, actor, params, prev, items)
  values (p_city, p_actor, p_params, v_prev, p_items)
  returning id into v_run_id;

  return jsonb_build_object('run_id', v_run_id);
end;
$$;

-- 되돌리기(20261103000700_assign.sql + week). prev 항목이 객체({assignee, week})면 둘 다 복원, 옛 run의 문자열/null
-- 항목이면 assignee만(옛 run은 week를 건드리지 않았다). 나머지 규칙은 그대로.
create or replace function public.app_assign_undo(p_actor text, p_city bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_run public.assign_runs;
  v_item record;
  v_row public.boundaries;
  v_prev jsonb;
  v_restored int := 0;
  v_skipped int := 0;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;

  select * into v_run from public.assign_runs
   where city_id = p_city and undone_at is null
   order by id desc limit 1 for update;
  if not found then
    return jsonb_build_object('restored', 0, 'skipped', 0);
  end if;

  for v_item in select * from jsonb_to_recordset(v_run.items) as x(bid text, name text) order by x.bid loop
    select * into v_row from public.boundaries where city_id = p_city and bid = v_item.bid for update;
    if found and v_row.assignee = v_item.name then
      v_prev := v_run.prev -> v_item.bid;
      if jsonb_typeof(v_prev) = 'object' then
        update public.boundaries set assignee = v_prev ->> 'assignee', week = (v_prev ->> 'week')::int
         where city_id = p_city and bid = v_item.bid;
      else
        update public.boundaries set assignee = (v_run.prev ->> v_item.bid)
         where city_id = p_city and bid = v_item.bid;
      end if;
      v_restored := v_restored + 1;
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  update public.assign_runs set undone_at = now() where id = v_run.id;

  return jsonb_build_object('restored', v_restored, 'skipped', v_skipped);
end;
$$;

-- app_dashboard 확장: 바운더리마다 kind·week, 도시 main_road_k. 20261104000200_city_locals.sql(마지막 정의)의
-- 본문을 그대로 옮겨 그것만 더한다.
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
      'assign_defaults', null::jsonb, 'sheet_imported_at', null::timestamptz,
      'period_from', null::date, 'period_to', null::date, 'locals', '[]'::jsonb, 'main_road_k', null::jsonb,
      'surveyors', '[]'::jsonb, 'submissions', '[]'::jsonb,
      'boundaries', '[]'::jsonb, 'daily', '[]'::jsonb);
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
    'locals', to_jsonb(v_city.locals),
    'main_road_k', to_jsonb(v_city.main_road_k),
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_today),
      '[]'::jsonb),
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'bid', b.bid, 'kind', b.kind, 'week', b.week, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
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

-- 수동 배정(20261103000300_edits.sql 본문 + week = null). 손으로 담당자를 바꾸면 그 행은 주차 계획에서 빠진다.
create or replace function public.app_set_assignee(p_actor text, p_city bigint, p_bid text, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.boundaries where city_id = p_city and bid = p_bid) then
    raise exception 'not_found';
  end if;
  if p_name is not null and not public.is_surveyor(p_name) then
    raise exception 'bad_request';
  end if;

  update public.boundaries set assignee = p_name, week = null where city_id = p_city and bid = p_bid;
  return public.app_boundary_row(p_city, p_bid);
end;
$$;
