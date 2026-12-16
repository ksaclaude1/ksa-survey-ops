-- 완료 처리 날짜 (사용자 요청 2026-11-04): 완료 처리 → 완료일이 비어 있으면 오늘, 시작일도 비어 있으면 오늘.
-- 되돌리기 → 완료 처리가 채운 날짜만 지운다(사용자가 직접 넣은 날짜·rst 자동 날짜는 그대로). 무엇을 채웠는지는 두 열에 남긴다.
-- 본문은 20261103001100_final_fixes.sql의 app_set_manual_done + 시작일 채우기·되돌리기 지우기.
alter table public.boundaries
  add column if not exists done_filled_start boolean not null default false,
  add column if not exists done_filled_end boolean not null default false;

create or replace function public.app_set_manual_done(p_actor text, p_city bigint, p_bid text, p_done boolean, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
  v_fill_start boolean;
  v_fill_end boolean;
begin
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee = p_actor) then
    raise exception 'forbidden';
  end if;

  if p_done then
    if v_row.manual_done then
      return public.app_boundary_row(p_city, p_bid); -- 이미 완료 — 채움 표시를 덮어쓰지 않는다
    end if;
    if v_row.end_manual is null and v_row.end_auto is null
       and coalesce(v_row.start_manual, v_row.start_auto) > p_today then
      raise exception 'bad_request';
    end if;
    v_fill_end := v_row.end_manual is null and v_row.end_auto is null;
    v_fill_start := v_row.start_manual is null and v_row.start_auto is null
                    and coalesce(v_row.end_manual, v_row.end_auto, p_today) >= p_today; -- 완료일보다 뒤인 시작일은 안 만든다
    update public.boundaries
       set manual_done = true,
           manual_by = p_actor,
           manual_at = now(),
           end_manual = case when v_fill_end then p_today else end_manual end,
           start_manual = case when v_fill_start then p_today else start_manual end,
           done_filled_end = v_fill_end,
           done_filled_start = v_fill_start
     where city_id = p_city and bid = p_bid;
  else
    update public.boundaries
       set manual_done = false,
           end_manual = case when done_filled_end then null else end_manual end,
           start_manual = case when done_filled_start then null else start_manual end,
           done_filled_end = false,
           done_filled_start = false
     where city_id = p_city and bid = p_bid;
  end if;

  return public.app_boundary_row(p_city, p_bid);
end;
$$;

-- 날짜를 손으로 고치면 그 날짜는 사용자 것 — 되돌리기가 지우지 않게 채움 표시를 내린다.
create or replace function public.boundaries_clear_done_fill()
returns trigger
language plpgsql
as $$
begin
  if new.start_manual is distinct from old.start_manual and not (new.done_filled_start and not old.done_filled_start) then
    new.done_filled_start := false;
  end if;
  if new.end_manual is distinct from old.end_manual and not (new.done_filled_end and not old.done_filled_end) then
    new.done_filled_end := false;
  end if;
  return new;
end;
$$;

drop trigger if exists boundaries_clear_done_fill on public.boundaries;
create trigger boundaries_clear_done_fill
  before update of start_manual, end_manual on public.boundaries
  for each row execute function public.boundaries_clear_done_fill();

-- 완료 처리가 채운 시작일(오늘)보다 앞 날짜로 완료일을 고치면, 그 시작일은 사용자 값이 아니므로 완료일로 같이 당긴다
-- (안 그러면 '시작일 > 완료일'로 거절돼 사용자가 시작일부터 고쳐야 한다). 본문은 20261103000300_edits.sql + 이 한 분기.
create or replace function public.app_set_dates(p_actor text, p_city bigint, p_bid text, p_which text, p_date date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
  v_new_start date;
  v_new_end date;
begin
  if p_which not in ('start', 'end') then
    raise exception 'bad_request';
  end if;

  -- for update로 행을 잠근다: 이 아래에서 건드리지 않는 쪽 컬럼(start_manual/end_manual)을 이 스냅샷 값으로
  -- 그대로 써 넣으므로, 잠그지 않으면 동시에 다른 쪽 날짜를 바꾸는 호출의 결과를 덮어써 잃어버릴 수 있다.
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee = p_actor) then
    raise exception 'forbidden';
  end if;

  v_new_start := case when p_which = 'start' then p_date else v_row.start_manual end;
  v_new_end := case when p_which = 'end' then p_date else v_row.end_manual end;
  if p_which = 'end' and p_date is not null and v_row.done_filled_start and v_row.start_manual > p_date then
    v_new_start := p_date;
  end if;
  if coalesce(v_new_start, v_row.start_auto) is not null and coalesce(v_new_end, v_row.end_auto) is not null
     and coalesce(v_new_start, v_row.start_auto) > coalesce(v_new_end, v_row.end_auto) then
    raise exception 'bad_request';
  end if;

  update public.boundaries set start_manual = v_new_start, end_manual = v_new_end
   where city_id = p_city and bid = p_bid;

  return public.app_boundary_row(p_city, p_bid);
end;
$$;
