-- 17차(사용자 요청 2026-11-06 "[전체] 탭 속도도 줄여줘"): 폴리곤 판 번호(poly_rev)를 DB가 들고 있게 한다.
-- 12차부터 Edge는 poly_rev(bid→폴리곤 해시)를 내려고 60초 가벼운 새로고침에도 폴리곤을 전부 받았다(app_overview 871 ms 중
-- 폴리곤 없는 부분은 64 ms). 이제 바운더리 폴리곤·bid가 바뀔 때마다 트리거가 그 도시 판 번호를 올리고, 새 함수 둘이 그 값을
-- 같이 준다 — 가벼운 호출은 폴리곤을 아예 읽지 않는다.
-- 기존 함수는 다시 정의하지 않는다(새 표·함수·트리거만). app_overview·app_dashboard는 그대로 부른다(다른 브랜치가 재정의해도 따라감).
--
-- 판 번호 = 't' || 그 변경을 한 트랜잭션 번호(txid) || '.' || 그 트랜잭션 시작 시각(µs). 트랜잭션마다 달라서 같은 값 ↔ 같은 폴리곤
-- 묶음이다(되돌린 트랜잭션은 안 남음). 시각을 붙인 건 DB 복원(PITR·새 프로젝트)으로 txid가 다시 발급돼도 겹치지 않게(리뷰 M2).
-- clock_timestamp가 아니라 now()(트랜잭션 안에서 같은 값) — 한 트랜잭션의 두 번째 행부터 같은 값이라 다시 쓰지 않게.
-- 옛 TS 해시(16자리 hex)와 모양이 달라 옛 브라우저 보관본은 한 번 어긋나 폴리곤까지 다시 받는다(그 뒤 새 값으로 보관).
-- 바뀌는 길: 가져오기·재가져오기(upsert)·메인도로 메시/SHP·시트 가져오기·16차 지우기/이름 바꾸기·도시 삭제(cascade) — 모두
-- boundaries 표를 거치므로 트리거 하나로 잡는다. 폴리곤 값이 그대로인 upsert는 판을 올리지 않는다(행 트리거 WHEN).
--
-- cities에 열을 두지 않고 따로 표를 둔다: 가져오기(바운더리 행 잠금 → 판 갱신)와 도시 행을 먼저 잠그는 다른 함수가 서로
-- 기다리는 순서가 생기지 않게. FK도 없다(도시 삭제 cascade 중에 그 도시 판을 써도 막히지 않게) — 지운 도시의 줄은 남아도
-- 읽을 때 cities와 join하므로 무해하다.
create table public.poly_revs (
  city_id bigint primary key,
  rev text not null
);
alter table public.poly_revs enable row level security;
revoke all on table public.poly_revs from public, anon, authenticated;

create function public.poly_rev_bump(p_city bigint)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.poly_revs as p (city_id, rev) values (p_city, 't' || txid_current() || '.' || (extract(epoch from now()) * 1e6)::bigint)
  on conflict (city_id) do update set rev = excluded.rev where p.rev is distinct from excluded.rev;
$$;
revoke all on function public.poly_rev_bump(bigint) from public, anon, authenticated;

-- 넣기·지우기: 문장 단위(1,200행 가져오기도 도시마다 한 번).
create function public.boundaries_poly_rev_stmt()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    perform public.poly_rev_bump(c.city_id) from (select distinct city_id from poly_rev_new order by city_id) as c; -- 도시 순(잠금 순서 고정, 리뷰 M3)
  else
    perform public.poly_rev_bump(c.city_id) from (select distinct city_id from poly_rev_old order by city_id) as c;
  end if;
  return null;
end;
$$;

-- 고치기: 폴리곤·bid·도시가 실제로 바뀐 행만(상태·배정·날짜 갱신은 WHEN에서 걸러져 비용 없음). 같은 트랜잭션의 두 번째
-- 행부터는 poly_rev_bump가 같은 값이라 쓰지 않는다.
create function public.boundaries_poly_rev_row()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.poly_rev_bump(new.city_id);
  if old.city_id is distinct from new.city_id then
    perform public.poly_rev_bump(old.city_id);
  end if;
  return null;
end;
$$;

create trigger boundaries_poly_rev_ins
after insert on public.boundaries
referencing new table as poly_rev_new
for each statement execute function public.boundaries_poly_rev_stmt();

create trigger boundaries_poly_rev_del
after delete on public.boundaries
referencing old table as poly_rev_old
for each statement execute function public.boundaries_poly_rev_stmt();

create trigger boundaries_poly_rev_upd
after update of polygon, bid, city_id on public.boundaries
for each row
when (old.polygon is distinct from new.polygon or old.bid is distinct from new.bid or old.city_id is distinct from new.city_id)
execute function public.boundaries_poly_rev_row();

-- 지금 있는 도시 모두 첫 판.
insert into public.poly_revs (city_id, rev) select c.id, 't' || txid_current() || '.' || (extract(epoch from now()) * 1e6)::bigint from public.cities as c;

-- [전체] 판 번호 = 도시마다 (id, 판)을 이어 붙인 해시 — 한 도시라도 바뀌거나 도시가 생기고 없어지면 달라진다.
create function public.overview_poly_rev()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select 'o' || left(md5(coalesce(string_agg(c.id || ':' || coalesce(p.rev, ''), ',' order by c.id), '')), 16)
    from public.cities as c left join public.poly_revs as p on p.city_id = c.id;
$$;
revoke all on function public.overview_poly_rev() from public, anon, authenticated;

-- [전체] 폴리곤(전체 호출용): app_overview(p_polygons = true)는 부를 때마다 모든 점을 소수 6자리로 반올림한다(리야드급 3개 도시
-- ≈ 0.3~0.9 s, [전체] 첫 열기의 대부분). 같은 반올림을 폴리곤이 바뀔 때 한 번만 해 두고(polygon6) 전체 호출은 그걸 붙인다.
-- 원래 polygon은 그대로(엔진 계산은 원래 자릿수). 반올림 식은 20261105001500 app_overview와 글자 그대로 같다 — 테스트가
-- app_overview(true)와 결과가 같은지 본다.
alter table public.boundaries add column polygon6 jsonb;

create function public.polygon_round6(p jsonb)
returns jsonb
language sql
immutable
set search_path = public
as $$
  select coalesce((
    select jsonb_agg((
        select jsonb_agg(jsonb_build_array(round((pt.v ->> 0)::numeric, 6), round((pt.v ->> 1)::numeric, 6)) order by pt.n)
          from jsonb_array_elements(ring.v) with ordinality as pt(v, n)) order by ring.n)
      from jsonb_array_elements(p) with ordinality as ring(v, n)), '[]'::jsonb);
$$;
revoke all on function public.polygon_round6(jsonb) from public, anon, authenticated;

create function public.boundaries_polygon6()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' or new.polygon is distinct from old.polygon or new.polygon6 is null then
    new.polygon6 := public.polygon_round6(new.polygon);
  end if;
  return new;
end;
$$;

create trigger boundaries_polygon6
before insert or update of polygon, polygon6 on public.boundaries
for each row execute function public.boundaries_polygon6();

update public.boundaries set polygon6 = public.polygon_round6(polygon);

-- [전체] — app_overview + poly_rev. 판 번호를 먼저 읽는다(그 사이 폴리곤이 바뀌면 다음 새로고침에서 판이 어긋나 다시 받게 —
-- 거꾸로 읽으면 새 판 번호에 옛 폴리곤이 보관될 수 있다). 폴리곤은 늘 빼고 받아(app_overview false) 전체 호출이면 polygon6을
-- 같은 자리에 붙인다(순서는 app_overview 그대로). 권한은 app_overview(app_me)가 본다.
create function public.app_overview_rev(p_actor text, p_polygons boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rev text;
  v jsonb;
begin
  v_rev := public.overview_poly_rev();
  v := public.app_overview(p_actor, false);
  if p_polygons then
    v := jsonb_set(v, '{rows}', coalesce((
      select jsonb_agg(jsonb_set(r.e, '{boundaries}', coalesce((
          select jsonb_agg(x.b || jsonb_build_object('polygon', coalesce(bb.polygon6, public.polygon_round6(bb.polygon), '[]'::jsonb))
                           order by x.n)
            from jsonb_array_elements(r.e -> 'boundaries') with ordinality as x(b, n)
            left join public.boundaries as bb on bb.city_id = (r.e ->> 'id')::bigint and bb.bid = x.b ->> 'bid'),
          '[]'::jsonb)) order by r.n)
        from jsonb_array_elements(v -> 'rows') with ordinality as r(e, n)), '[]'::jsonb));
  end if;
  return v || jsonb_build_object('poly_rev', v_rev);
end;
$$;
revoke all on function public.app_overview_rev(text, boolean) from public, anon, authenticated;
grant execute on function public.app_overview_rev(text, boolean) to service_role;

-- app_dashboard(20261105000900 판)에서 바운더리 'polygon' 키만 뺀 복사본 — 60초 가벼운 새로고침용(내부용, app_dashboard_rev만 부른다).
-- !! app_dashboard를 다시 정의하면 app_dashboard_light도 같이 — 그 마이그레이션에서 이 함수도 같이 다시 정의해야 한다. test/dashboard.test.ts
--    'dashboard_light_equals_full'이 두 결과가 폴리곤만 빼고 같은지 보아 어긋나면 깨진다.
create function public.app_dashboard_light(p_actor text, p_city_id bigint, p_today date)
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
          'note', b.note) order by b.bid collate "C")
         from public.v_boundaries as b where b.city_id = v_city.id),
      '[]'::jsonb),
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.day desc, d.name collate "C")
         from public.daily_km as d where d.city_id = v_city.id),
      '[]'::jsonb),
    'daily_done', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'done_m', d.done_m, 'done_boundaries', d.done_boundaries)
                        order by d.day desc, d.name collate "C")
         from public.daily_done as d where d.city_id = v_city.id and d.day > p_today - 14 and d.day <= p_today),
      '[]'::jsonb)
  ) || case when public.is_admin(p_actor)
            then jsonb_build_object('sheet_id', (select s.value #>> '{}' from public.settings as s where s.key = 'sheet_id'))
            else '{}'::jsonb end;
end;
$$;
revoke all on function public.app_dashboard_light(text, bigint, date) from public, anon, authenticated;

-- 도시 화면 — app_dashboard + poly_rev(그 도시 판). app_dashboard는 바운더리 폴리곤을 실어서 리야드급이면 DB 안에서만 그 대부분의
-- 시간을 쓴다(폴리곤 없는 같은 함수의 3~5배). 가벼운 호출(p_polygons = false)은 폴리곤 키만 뺀 복사본 app_dashboard_light를
-- 부른다. 판 번호를 먼저 읽는 이유는 위와 같다. 권한·도시 확인은 두 함수가 한다.
create function public.app_dashboard_rev(p_actor text, p_city_id bigint, p_today date, p_polygons boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_revs jsonb;
  v jsonb;
begin
  v_revs := coalesce((select jsonb_object_agg(p.city_id::text, p.rev) from public.poly_revs as p), '{}'::jsonb);
  v := case when p_polygons then public.app_dashboard(p_actor, p_city_id, p_today)
            else public.app_dashboard_light(p_actor, p_city_id, p_today) end;
  return v || jsonb_build_object('poly_rev', coalesce(v_revs ->> (v ->> 'city_id'), 't0'));
end;
$$;
revoke all on function public.app_dashboard_rev(text, bigint, date, boolean) from public, anon, authenticated;
grant execute on function public.app_dashboard_rev(text, bigint, date, boolean) to service_role;
