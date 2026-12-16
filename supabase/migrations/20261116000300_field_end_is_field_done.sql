-- 102차(사용자 2026-11-16):
-- 1) 「현장 조사자는 완료날짜 넣어도 자동으로 완료처리 하지말고 현장 완료에만 자동으로 체크되게 해줘」
--    담당이 현장 조사자인 바운더리는 완료일(사람·자동)이 있으면 「진행중」(date_status) — 「완료」는 상태 고르기·영상 조사 [둘 다 완료]로만.
--    완료일을 넣거나 바꾸면 [현장 완료]가 그 날로 체크된다(트리거 — 현황 날짜 칸·시트 가져오기·업로더 창 어느 길이든).
-- 2) 「영상 조사 현황에 현장 완료일이 바운더리현황에서 같은 바운더리 완료일이랑 같아야」
--    같은 트리거가 둘을 묶는다: 완료일이 바뀌면 현장 완료일이 따라가고, 완료일 없이 현장 완료가 체크되면(자동 체크·비고 체크·업로더 창)
--    완료일을 그 날로 채운다. 현장 완료를 풀면(완료 아닌 바운더리) 같은 날로 묶여 있던 완료일도 지운다. 완료일을 지우면 현장 완료도 푼다.
-- 3) 「현장 조사자들이 현장 완료 체크되면 시트에는 완료로 표시해줘」: compute_city_boundaries에 sheet_status(현장 완료 = '완료').
--    시트 가져오기가 그 '완료'를 읽어도 현장 조사자 바운더리는 완료로 안 만들고 현장 완료로만 받는다(app_sheet_import).
-- 한 번 고치기: 이미 현장 완료 + 완료일이 있는 현장 조사자 바운더리의 현장 완료일을 완료일로 맞춘다(11-15 관리자가 체크한 뒤 완료일을 넣은 7개).

create or replace function public.date_status(b public.boundaries) returns text
language sql stable
as $$ select case when public.eff_end(b) is not null then case when public.is_field(b.assignee) then '진행중' else '완료' end
                  when public.eff_start(b) <= (now() at time zone 'Asia/Riyadh')::date then '진행중'
                  else '진행예정' end $$;

create function public.boundaries_field_end_sync() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_day date;
  v_same_who boolean := tg_op = 'INSERT' or new.assignee is not distinct from old.assignee;
begin
  if not public.is_field(new.assignee) then
    return new;
  end if;
  if (tg_op = 'INSERT' and new.end_manual is not null)
     or (tg_op = 'UPDATE' and v_same_who and new.end_manual is distinct from old.end_manual) then
    if new.end_manual is not null then -- 완료일 넣음·바꿈 → 현장 완료 그 날
      new.field_done_by := case when tg_op = 'UPDATE' and old.field_done then old.field_done_by else '자동' end;
      new.field_done := true;
      new.field_done_at := (new.end_manual + time '12:00') at time zone 'Asia/Riyadh';
    elsif old.field_done and new.field_done then -- 완료일 지움 → 현장 완료도 풂(다시 자동 체크는 됨)
      new.field_done := false;
      new.field_done_at := null;
      new.field_done_by := null;
    end if;
    return new;
  end if;
  if new.field_done and (tg_op = 'INSERT' or not old.field_done) then -- 현장 완료 새로 체크
    v_day := public.eff_end(new);
    if v_day is not null then -- 완료일이 이미 있으면 현장 완료일을 그 날로
      new.field_done_at := (v_day + time '12:00') at time zone 'Asia/Riyadh';
    else -- 없으면 완료일을 현장 완료 날로
      v_day := (coalesce(new.field_done_at, now()) at time zone 'Asia/Riyadh')::date;
      if coalesce(public.eff_start(new) <= v_day, true) then
        new.end_manual := v_day;
        new.end_manual_at := now();
      end if;
    end if;
  elsif tg_op = 'UPDATE' and v_same_who and old.field_done and not new.field_done and old.end_manual is not null
        and old.end_manual = (old.field_done_at at time zone 'Asia/Riyadh')::date and public.eff_status(old) <> '완료' then
    new.end_manual := null; -- 현장 완료 풂 → 같은 날로 묶여 있던 완료일도
    new.end_manual_at := now();
  end if;
  return new;
end;
$$;

-- BEFORE 트리거는 이름 순 — boundaries_assignee_resets_field·boundaries_sync_manual_done 뒤에 돈다(담당이 바뀌면 아무것도 안 묶음).
create trigger boundaries_zz_field_end_sync
  before insert or update on public.boundaries
  for each row execute function public.boundaries_field_end_sync();

-- 3) 시트 표의 상태 칸
create or replace function public.compute_city_boundaries(p_city bigint)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'bid', b.bid, 'kind', b.kind, 'assignee', b.assignee, 'length_m', b.length_m, 'status', b.status,
           'sheet_status', case when b.field_done and b.assignee_field then '완료' else b.status end,
           'start_date', b.start_date, 'end_date', b.end_date) order by b.bid collate "C"), '[]'::jsonb)
    from public.v_boundaries as b where b.city_id = p_city;
$$;

-- 20261105000800_sheet_last_action.sql app_sheet_import 본문 그대로 + 현장 조사자 바운더리의 시트 '완료' = 현장 완료(사람 완료 아님).
create or replace function public.app_sheet_import(p_actor text, p_city bigint, p_rows jsonb, p_daily jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row record;
  v_day record;
  v_boundary public.boundaries;
  v_new public.boundaries;
  v_new_start date;
  v_new_end date;
  v_assignee text;
  v_field boolean;
  v_updated int := 0;
  v_daily int := 0;
  v_unknown_bids text[] := '{}';
  v_unknown_names text[] := '{}';
  v_bad_rows text[] := '{}';
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities where id = p_city) then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_typeof(p_daily) is distinct from 'array' then
    raise exception 'bad_request';
  end if;

  for v_row in
    select * from jsonb_to_recordset(p_rows)
      as x(bid text, assignee text, status text, "start" date, "end" date, note text)
  loop
    select * into v_boundary from public.boundaries
     where city_id = p_city and bid = v_row.bid for update;
    if not found then
      v_unknown_bids := array_append(v_unknown_bids, v_row.bid);
      continue;
    end if;

    v_new_start := v_row."start";
    v_new_end := v_row."end";
    v_new := v_boundary;
    v_new.start_manual := v_new_start;
    v_new.end_manual := v_new_end;
    if v_new_start is distinct from v_boundary.start_manual then
      v_new.start_manual_at := now();
    end if;
    if v_new_end is distinct from v_boundary.end_manual then
      v_new.end_manual_at := now();
    end if;
    if public.eff_start(v_new) > public.eff_end(v_new) then
      v_bad_rows := array_append(v_bad_rows, v_row.bid);
      continue;
    end if;

    if v_row.assignee is null then
      v_assignee := null;
    elsif public.is_surveyor(v_row.assignee) then
      v_assignee := v_row.assignee;
    else
      v_unknown_names := array_append(v_unknown_names, v_row.assignee);
      v_assignee := v_boundary.assignee;
    end if;
    -- 102차: 현장 조사자 바운더리의 '완료' = 현장 완료(이미 체크면 그대로 — 트리거가 완료일과 묶는다). 사람 완료(manual_done)는 안 켠다.
    v_field := v_row.status = '완료' and public.is_field(v_assignee);

    update public.boundaries set
        assignee = v_assignee,
        note = v_row.note,
        start_manual = v_new_start,
        start_manual_at = v_new.start_manual_at,
        end_manual = v_new_end,
        end_manual_at = v_new.end_manual_at,
        manual_done = case when v_row.status = '완료' and not v_field then true else manual_done end,
        manual_by = case when v_row.status = '완료' and not v_field then p_actor else manual_by end,
        manual_at = case when v_row.status = '완료' and not v_field then now() else manual_at end,
        field_done = field_done or v_field,
        field_done_at = case when v_field and not field_done then now() else field_done_at end,
        field_done_by = case when v_field and not field_done then p_actor else field_done_by end,
        status_auto = case when v_row.status = '진행중' then '진행중' else status_auto end,
        status_auto_at = case when v_row.status = '진행중' and status_auto is distinct from '진행중' then now()
                              else status_auto_at end
      where city_id = p_city and bid = v_row.bid;
    v_updated := v_updated + 1;
  end loop;

  for v_day in
    select * from jsonb_to_recordset(p_daily) as x(day date, name text, km double precision)
  loop
    if not public.is_surveyor(v_day.name) then
      v_unknown_names := array_append(v_unknown_names, v_day.name);
      continue;
    end if;

    insert into public.daily_km (city_id, day, name, km, source)
    values (p_city, v_day.day, v_day.name, v_day.km, '시트')
    on conflict (city_id, day, name) do update set km = excluded.km, source = excluded.source;
    v_daily := v_daily + 1;
  end loop;

  update public.cities set sheet_imported_at = now() where id = p_city;

  return jsonb_build_object(
    'updated', v_updated,
    'daily', v_daily,
    'unknown_bids', to_jsonb(v_unknown_bids),
    'unknown_names', to_jsonb(v_unknown_names),
    'bad_rows', to_jsonb(v_bad_rows));
end;
$$;

-- 한 번 고치기(다시 돌려도 같음): 현장 완료 + 완료일 있는 현장 조사자 바운더리 — 현장 완료일 = 완료일.
update public.boundaries set field_done_at = (end_manual + time '12:00') at time zone 'Asia/Riyadh'
 where field_done and end_manual is not null and public.is_field(assignee)
   and (field_done_at at time zone 'Asia/Riyadh')::date is distinct from end_manual;
