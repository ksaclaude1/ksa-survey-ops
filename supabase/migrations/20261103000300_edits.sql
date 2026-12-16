-- 리스트 수정: 배정·수동 완료·날짜. 권한은 SQL에서(관리자 또는 담당자), 모양 검사는 TS에서.
-- 세 함수 모두 바뀐 바운더리를 app_dashboard의 boundaries 항목과 같은 모양(v_boundaries 한 행)으로 돌려준다
-- — 화면이 그 행만 갈아 끼운다.

-- app_dashboard의 boundaries 항목과 같은 jsonb 모양. 세 함수가 공유한다.
create function public.app_boundary_row(p_city bigint, p_bid text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  return (
    select jsonb_build_object(
        'bid', b.bid, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
        'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m, 'manual_done', b.manual_done,
        'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
        'note', b.note)
      from public.v_boundaries as b
     where b.city_id = p_city and b.bid = p_bid
  );
end;
$$;

-- 담당자 배정. p_name = null이면 미배정. 관리자만. 대상은 활성 조사자여야(아니면 bad_request).
create function public.app_set_assignee(p_actor text, p_city bigint, p_bid text, p_name text)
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

  update public.boundaries set assignee = p_name where city_id = p_city and bid = p_bid;
  return public.app_boundary_row(p_city, p_bid);
end;
$$;

-- 수동 완료 표시/되돌리기. 관리자 또는 담당자(assignee = p_actor인 활성 조사자). 완료 처리 시 기존 완료일
-- (자동·수동 모두)이 없으면 오늘을 넣는다. 되돌릴 때는 manual_done만 거짓으로 — 이 함수가 넣은 end_manual을
-- 골라 지울 수는 없으므로 그대로 둔다(날짜를 자동으로 되돌리는 건 app_set_dates가 한다).
create function public.app_set_manual_done(p_actor text, p_city bigint, p_bid text, p_done boolean, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
begin
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid;
  if not found then
    raise exception 'not_found';
  end if;
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee = p_actor) then
    raise exception 'forbidden';
  end if;

  if p_done then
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

-- 시작일/완료일 수동 수정. p_date = null이면 자동으로 되돌리기(해당 manual 컬럼을 비운다). 관리자 또는 담당자.
-- 바뀐 뒤 효과 날짜(수동 있으면 수동, 없으면 자동)로 시작일 > 완료일이 되면 bad_request.
create function public.app_set_dates(p_actor text, p_city bigint, p_bid text, p_which text, p_date date)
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
  if coalesce(v_new_start, v_row.start_auto) is not null and coalesce(v_new_end, v_row.end_auto) is not null
     and coalesce(v_new_start, v_row.start_auto) > coalesce(v_new_end, v_row.end_auto) then
    raise exception 'bad_request';
  end if;

  update public.boundaries set start_manual = v_new_start, end_manual = v_new_end
   where city_id = p_city and bid = p_bid;

  return public.app_boundary_row(p_city, p_bid);
end;
$$;

revoke all on function public.app_boundary_row(bigint, text) from public, anon, authenticated;
revoke all on function public.app_set_assignee(text, bigint, text, text) from public, anon, authenticated;
revoke all on function public.app_set_manual_done(text, bigint, text, boolean, date) from public, anon, authenticated;
revoke all on function public.app_set_dates(text, bigint, text, text, date) from public, anon, authenticated;
grant execute on function public.app_boundary_row(bigint, text) to service_role;
grant execute on function public.app_set_assignee(text, bigint, text, text) to service_role;
grant execute on function public.app_set_manual_done(text, bigint, text, boolean, date) to service_role;
grant execute on function public.app_set_dates(text, bigint, text, text, date) to service_role;
