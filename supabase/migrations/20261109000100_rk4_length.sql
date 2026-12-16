-- 51차(사용자 2026-11-09 "총연장 계산할 때도 rk4 따로 계산해줘", 보정 "rk4도 txt 있으면 거기서 가지고와"):
--   boundaries.rk4_length_m = 그 바운더리 연장(length_m)과 같은 출처에서 ROAD_K 4만 더한 길이(m).
--     txt 출처 = txt 오프셋 중 RK4, 링크 매칭 출처 = 매칭 링크 중 RK4, SUM_LEN 출처 = null(링크별 자료 없음 — 화면은 엔진 rk4_total_m으로),
--     메인 = 0. 가져오기(화면 importPlan)·[골목길 연장 다시 계산]이 정해 boundaries_upsert·add_only·stage/overwrite로 보낸다.
--   저장 함수 셋은 행에 rk4_length_m이 없으면 null로 쓴다(옛 화면·시트 연장 덮기 = 출처가 달라졌으니 모름).
--   대시보드 둘·[전체]·app_boundary_row는 바운더리에 rk4_length_m을 더한다(행 모양이 같아야 60초 새로고침이 '같은 값'으로 본다, 49차 교훈).
-- 본문은 모두 가장 최근 정의 그대로 + 위 변경만:
--   v_boundaries·app_dashboard·app_dashboard_light·app_overview·app_boundary_row = 20261108000600_kpi_split.sql,
--   app_boundaries_upsert = 20261104000300_main_road.sql, app_boundaries_insert_new = 20261106000300_import_addonly.sql,
--   app_boundaries_overwrite = 20261108000200_import_overwrite.sql.

alter table public.boundaries add column if not exists rk4_length_m double precision;

-- v_boundaries는 b.*가 만들 때 굳는다 — 새 열을 실으려면 지우고 다시 만든다(20261108000600과 같은 정의).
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

-- 20261104000300_main_road.sql app_boundaries_upsert 본문 + rk4_length_m.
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
  -- 51차: rk4_length_m = 숫자(0 이상) 또는 null·없음(TS boundaryRowArg와 같은 이중 방어)
  if exists (select 1 from jsonb_array_elements(p_rows) as r
              where case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision < 0
                         else jsonb_typeof(coalesce(r.value -> 'rk4_length_m', 'null')) <> 'null' end) then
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

  insert into public.boundaries (city_id, bid, polygon, link_count, length_m, kind, rk4_length_m)
  select p_city, r.value ->> 'bid', r.value -> 'polygon',
         coalesce((r.value ->> 'link_count')::int, 0), coalesce((r.value ->> 'length_m')::double precision, 0),
         coalesce(r.value ->> 'kind', b.kind, 'alley'),
         case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision end
    from jsonb_array_elements(p_rows) as r
    left join public.boundaries as b on b.city_id = p_city and b.bid = r.value ->> 'bid'
  on conflict (city_id, bid) do update
    set polygon = excluded.polygon, link_count = excluded.link_count, length_m = excluded.length_m, kind = excluded.kind,
        rk4_length_m = excluded.rk4_length_m;

  return jsonb_build_object('inserted', v_total - v_existing, 'updated', v_existing);
end;
$$;

-- 20261106000300_import_addonly.sql app_boundaries_insert_new 본문 + rk4_length_m.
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
  if exists (select 1 from jsonb_array_elements(p_rows) as r
              where case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision < 0
                         else jsonb_typeof(coalesce(r.value -> 'rk4_length_m', 'null')) <> 'null' end) then
    raise exception 'bad_request';
  end if;

  insert into public.boundaries (city_id, bid, polygon, link_count, length_m, kind, rk4_length_m)
  select p_city, n.bid, n.polygon, n.link_count, n.length_m, n.kind, n.rk4_length_m
    from (select distinct on (lower(r.value ->> 'bid'))
                 r.value ->> 'bid' as bid, r.value -> 'polygon' as polygon,
                 coalesce((r.value ->> 'link_count')::int, 0) as link_count,
                 coalesce((r.value ->> 'length_m')::double precision, 0) as length_m,
                 coalesce(r.value ->> 'kind', 'alley') as kind,
                 case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision end as rk4_length_m
            from jsonb_array_elements(p_rows) with ordinality as r(value, n)
           order by lower(r.value ->> 'bid'), r.n) as n
   where not exists (select 1 from public.boundaries as b where b.city_id = p_city and lower(b.bid) = lower(n.bid))
  on conflict (city_id, bid) do nothing;
  get diagnostics v_inserted = row_count;

  return jsonb_build_object('inserted', v_inserted, 'skipped', v_total - v_inserted);
end;
$$;

-- 20261108000200_import_overwrite.sql app_boundaries_overwrite 본문 + rk4_length_m(쌓은 행 jsonb에서).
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

  insert into public.boundaries (city_id, bid, polygon, link_count, length_m, kind, rk4_length_m)
  select p_city, n.bid, n.polygon, n.link_count, n.length_m, p_kind, n.rk4_length_m
    from (select distinct on (lower(r.value ->> 'bid'))
                 r.value ->> 'bid' as bid, r.value -> 'polygon' as polygon,
                 coalesce((r.value ->> 'link_count')::int, 0) as link_count,
                 coalesce((r.value ->> 'length_m')::double precision, 0) as length_m,
                 case when jsonb_typeof(r.value -> 'rk4_length_m') = 'number' then (r.value ->> 'rk4_length_m')::double precision end as rk4_length_m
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

-- 20261108000600_kpi_split.sql app_dashboard 본문 + 바운더리 rk4_length_m.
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
          'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m, 'rk4_length_m', b.rk4_length_m) order by b.bid collate "C")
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
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261108000600_kpi_split.sql app_dashboard_light 본문 + 바운더리 rk4_length_m.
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
          'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m, 'rk4_length_m', b.rk4_length_m) order by b.bid collate "C")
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
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261108000600_kpi_split.sql app_overview 본문 + 바운더리 rk4_length_m.
create or replace function public.app_overview(p_actor text, p_polygons boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_last_run jsonb;
begin
  v_me := public.app_me(p_actor); -- 활성 사용자가 아니면 not_found

  v_last_run := (select jsonb_build_object('id', r.id, 'day', r.day, 'status', r.status, 'reason', r.reason,
                                           'finished_at', r.finished_at, 'requested_at', r.requested_at)
                   from public.compute_runs as r order by r.id desc limit 1);

  return jsonb_build_object(
    'me', v_me,
    'cities', coalesce(
      (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c), '[]'::jsonb),
    'deadline', coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb),
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor and not u.hidden),
      '[]'::jsonb),
    'last_run', v_last_run,
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', c.id, 'name', c.name, 'sheet_only', c.sheet_only, 'total_src', c.total_src,
          'rk4_ready', not c.sheet_only and c.network_md5 is not null, 'has_city_total', c.total_m is not null, -- 49차 리뷰 I1·I2
          'total_m', coalesce(c.total_m, s.alley_m)
                     + case when c.total_src = '시트' then 0 else s.main_m end,
          'done_m', s.done_m,
          'counts', jsonb_build_object('진행예정', s.planned, '진행중', s.doing, '완료', s.done),
          'period_from', c.period_from, 'period_to', c.period_to,
          'last_processed_day', c.last_processed_day,
          'boundaries', s.rows) order by c.name collate "C", c.id)
        from public.cities as c
        cross join lateral (
          select coalesce(sum(b.length_m) filter (where b.kind is distinct from 'main'), 0) as alley_m,
                 coalesce(sum(b.length_m) filter (where b.kind = 'main'), 0) as main_m,
                 coalesce(sum(case when b.status = '완료' then b.length_m
                                   else least(coalesce(b.done_m_shown, 0), b.length_m) end), 0) as done_m,
                 count(*) filter (where b.status = '진행예정') as planned,
                 count(*) filter (where b.status = '진행중') as doing,
                 count(*) filter (where b.status = '완료') as done,
                 coalesce(jsonb_agg(jsonb_build_object(
                     'bid', b.bid, 'kind', b.kind, 'status', b.status, 'length_m', b.length_m, 'done_m', b.done_m_shown,
                     'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m, 'rk4_length_m', b.rk4_length_m)
                   || case when not p_polygons then '{}'::jsonb else jsonb_build_object(
                     -- 좌표 소수 6자리(≈0.1 m)로 — 모든 도시를 한 번에 실어 원래 자릿수(15~17)면 리야드급 3개 도시가 수 MB.
                     'polygon', coalesce((
                       select jsonb_agg((
                           select jsonb_agg(jsonb_build_array(round((pt.v ->> 0)::numeric, 6), round((pt.v ->> 1)::numeric, 6)) order by pt.n)
                             from jsonb_array_elements(ring.v) with ordinality as pt(v, n)) order by ring.n)
                         from jsonb_array_elements(b.polygon) with ordinality as ring(v, n)), '[]'::jsonb)) end
                   order by b.bid collate "C"), '[]'::jsonb) as rows
            from public.v_boundaries as b where b.city_id = c.id) as s),
      '[]'::jsonb))
    || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;

-- 20261108000600_kpi_split.sql app_boundary_row 본문 + rk4_length_m.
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
          'done_rk4_m', b.done_rk4_m, 'rk4_total_m', b.rk4_total_m, 'rk4_length_m', b.rk4_length_m)
      from public.v_boundaries as b
     where b.city_id = p_city and b.bid = p_bid
  );
end;
$$;

-- 51차 보정 3(사용자 2026-11-09 "Link_k 기준에 넣을 필요 없어"): 엔진 배정이 LINK_K 4·5를 이제 센다(engine assign_links rule v3).
-- 47차 'migrate'와 같은 막기 — 도시마다 v3 첫 실행 날을 settings 'alley_rule_v3' {"<city_id>": "YYYY-MM-DD"}에 남기고, 러너(ci/compute.py)는
-- 표시가 없거나 day <= 첫 날이면 migrate_v3로 계산한다(LINK_K 때문에 새로 얻은 이미 rst 2 링크 = 'migrate', 그날 실적 아님).
-- 20261108000400_alley_rule.sql compute_alley_rule_done·compute_alley_rule_mark 본문 그대로 + 키만 'alley_rule_v3'.
create function public.compute_alley_rule_v3_done()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select s.value from public.settings as s
                    where s.key = 'alley_rule_v3' and jsonb_typeof(s.value) = 'object'), '{}'::jsonb);
$$;
revoke all on function public.compute_alley_rule_v3_done() from public, anon, authenticated;
grant execute on function public.compute_alley_rule_v3_done() to service_role;

create function public.compute_alley_rule_v3_mark(p_city bigint, p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_city is null or p_day is null or not exists (select 1 from public.cities where id = p_city) then
    raise exception 'bad_request';
  end if;
  insert into public.settings (key, value) values ('alley_rule_v3', jsonb_build_object(p_city::text, p_day))
  on conflict (key) do update
    set value = case when jsonb_typeof(public.settings.value) = 'object'
                     then jsonb_build_object(p_city::text, p_day) || public.settings.value
                     else jsonb_build_object(p_city::text, p_day) end;
  return (select value from public.settings where key = 'alley_rule_v3');
end;
$$;
revoke all on function public.compute_alley_rule_v3_mark(bigint, date) from public, anon, authenticated;
grant execute on function public.compute_alley_rule_v3_mark(bigint, date) to service_role;
