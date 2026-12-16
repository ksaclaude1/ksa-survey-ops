-- 자동 배분 확정(미리보기 결과를 실제로 적용)·되돌리기. 배분 계산(미리보기) 자체는 화면 쪽(Task 6)에서
-- 만들고, 여기는 그 결과(items)를 저장·적용·취소만 한다. params(배분에 쓴 사람·기간·제외 요일)는 다음
-- 배분 화면의 기본값으로 쓰려고 해석 없이 그대로 저장한다.
create table public.assign_runs (
  id bigint generated always as identity primary key,
  city_id bigint references public.cities on delete cascade,
  actor text,
  at timestamptz default now(),
  params jsonb not null,
  prev jsonb not null, -- {bid: 이전 assignee|null} — 되돌리기용
  items jsonb not null, -- [{bid,name}] — 이 run이 배정한 값
  undone_at timestamptz
);
alter table public.assign_runs enable row level security;

-- 확정. 관리자만. items의 모든 bid가 지금 status(뷰 기준) = '진행예정'이고 name이 활성 조사자여야 한다 —
-- 미리보기를 만든 뒤 화면을 띄워둔 사이 누가 상태를 바꿨을 수 있어(동시수정), 하나라도 안 맞으면 통째로
-- 'stale'로 끊고 아무것도 바꾸지 않는다(화면: "그사이 상태가 바뀌었습니다. 미리보기를 다시 만드세요.").
-- app_set_dates와 같은 패턴으로 행마다 for update 잠그고 나서 상태를 본다(동시 확정 레이스 방지) —
-- v_boundaries.status와 같은 식(manual_done → 완료)을 잠근 boundaries 행에서 직접 계산한다.
create function public.app_assign_apply(p_actor text, p_city bigint, p_items jsonb, p_params jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item record;
  v_row public.boundaries;
  v_status text;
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

  for v_item in select * from jsonb_to_recordset(p_items) as x(bid text, name text) loop
    select * into v_row from public.boundaries where city_id = p_city and bid = v_item.bid for update;
    if not found then
      raise exception 'stale';
    end if;
    v_status := case when v_row.manual_done then '완료' else v_row.status_auto end;
    if v_status <> '진행예정' or not public.is_surveyor(v_item.name) then
      raise exception 'stale';
    end if;
    v_prev := v_prev || jsonb_build_object(v_item.bid, v_row.assignee);
  end loop;

  update public.boundaries as b set assignee = x.name
    from jsonb_to_recordset(p_items) as x(bid text, name text)
   where b.city_id = p_city and b.bid = x.bid;

  insert into public.assign_runs (city_id, actor, params, prev, items)
  values (p_city, p_actor, p_params, v_prev, p_items)
  returning id into v_run_id;

  return jsonb_build_object('run_id', v_run_id);
end;
$$;

-- 되돌리기. 관리자만. 그 도시의 마지막 "미취소" run만(없으면 {"restored":0,"skipped":0}, undone_at도
-- 안 찍는다 — 취소할 run이 없으니). for update로 그 run을 잠가 동시에 되돌리기 두 번이 겹쳐도 하나만
-- 처리한다. 지금 assignee가 이 run이 넣은 이름과 같은 행만 이전 값(prev)으로 복원하고, 그 사이 사람이
-- 다시 바꾼 행(또는 지워진 bid)은 skipped로 센다(건드리지 않음).
create function public.app_assign_undo(p_actor text, p_city bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_run public.assign_runs;
  v_item record;
  v_row public.boundaries;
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

  for v_item in select * from jsonb_to_recordset(v_run.items) as x(bid text, name text) loop
    select * into v_row from public.boundaries where city_id = p_city and bid = v_item.bid for update;
    if found and v_row.assignee = v_item.name then
      update public.boundaries set assignee = (v_run.prev ->> v_item.bid)
       where city_id = p_city and bid = v_item.bid;
      v_restored := v_restored + 1;
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  update public.assign_runs set undone_at = now() where id = v_run.id;

  return jsonb_build_object('restored', v_restored, 'skipped', v_skipped);
end;
$$;

-- app_dashboard 확장: assign_defaults(그 도시의 마지막 run의 params, 없으면 null) 추가 — 다음 배분 화면이
-- 이걸로 사람·기간·제외요일 입력을 미리 채운다. 취소된 run도 포함(마지막 run 그 자체, "미취소"가 아니다 —
-- undo는 배정만 되돌리고 다음에 쓸 기본값 의도는 여전히 유효하므로). 20261103000500_import.sql은 고치지
-- 않고 여기서 create or replace한다(Ruling R1) — 같은 함수 객체라 revoke/grant는 그대로 유지된다.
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
      'assign_defaults', null::jsonb,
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

revoke all on function public.app_assign_apply(text, bigint, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.app_assign_undo(text, bigint) from public, anon, authenticated;
grant execute on function public.app_assign_apply(text, bigint, jsonb, jsonb) to service_role;
grant execute on function public.app_assign_undo(text, bigint) to service_role;
