-- 최종 리뷰 수정(Ruling R26). 앞 마이그레이션은 고치지 않고 create or replace한다(Ruling R1) — 같은 함수
-- 객체라 revoke/grant는 그대로 유지된다.

-- (1) 수동 완료: 완료일이 비어 있어 오늘(p_today)을 넣을 때, 효과 시작일(수동 > 자동)이 오늘보다 뒤면
-- 시작일 > 완료일이 되므로 bad_request(app_set_dates와 같은 규칙). 이미 완료일이 있으면 날짜를 안 바꾸니
-- 검사하지 않는다. app_set_dates와 같은 이유로 for update로 잠근다(읽은 날짜로 판정하고 쓰므로).
create or replace function public.app_set_manual_done(p_actor text, p_city bigint, p_bid text, p_done boolean, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
begin
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee = p_actor) then
    raise exception 'forbidden';
  end if;

  if p_done then
    if v_row.end_manual is null and v_row.end_auto is null
       and coalesce(v_row.start_manual, v_row.start_auto) > p_today then
      raise exception 'bad_request';
    end if;
    update public.boundaries
       set manual_done = true,
           manual_by = p_actor,
           manual_at = now(),
           end_manual = case when end_manual is null and end_auto is null then p_today else end_manual end
     where city_id = p_city and bid = p_bid;
  else
    update public.boundaries set manual_done = false where city_id = p_city and bid = p_bid;
  end if;

  return public.app_boundary_row(p_city, p_bid);
end;
$$;

-- (2) 자동 배분 확정: 행 잠금을 bid 순서로 — 두 확정이 같은 행들을 서로 다른 순서로 잠그면 교착(deadlock,
-- 500)이 날 수 있었다. 나머지는 20261103000700_assign.sql과 같다.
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
