-- 102차 Codex 검토(20261116000300 뒤 고침, 이미 배포된 파일은 그대로 둔다):
-- 1) high: 현장 조사자 계정을 끄면(active=false) is_field가 거짓이 돼 완료일 있는 바운더리가 「완료」로 읽혔다
--    → date_status는 field_user(활성 여부 안 봄)로. 담당이 바뀌면 현장 완료에 묶인 완료일도 같이 푼다(트리거).
-- 2) high: 변경 없는 시트 재가져오기가 보이는 날짜를 사람 날짜로 옮기며 시각을 올려 고른 「완료」를 이겼다 → 같으면 안 건드림.
-- 3) medium: 시트로 담당(현장 조사자)과 '완료'를 같이 넣으면 담당 바뀜 트리거가 현장 완료를 바로 껐다 → 따로 켠다.

create function public.field_user(p_name text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.users as u where u.name = p_name and u.is_field);
$$;
revoke all on function public.field_user(text) from public, anon, authenticated;
grant execute on function public.field_user(text) to service_role;

create or replace function public.date_status(b public.boundaries) returns text
language sql stable
as $$ select case when public.eff_end(b) is not null then case when public.field_user(b.assignee) then '진행중' else '완료' end
                  when public.eff_start(b) <= (now() at time zone 'Asia/Riyadh')::date then '진행중'
                  else '진행예정' end $$;

-- 20261116000300 boundaries_field_end_sync 본문 + 담당 바뀜이면 묶인 완료일도 푼다.
create or replace function public.boundaries_field_end_sync() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_day date;
  v_same_who boolean := tg_op = 'INSERT' or new.assignee is not distinct from old.assignee;
begin
  -- Codex 102 high: 담당이 바뀌면(해제·다른 사람) 현장 완료에 묶여 있던 완료일도 같이 푼다 — 남으면 일반 조사자·미배정
  -- 바운더리의 완료일 = 최종 완료로 읽힌다. 이름 바꾸기는 그대로(ksa.user_rename), 같은 쓰기에서 완료일을 직접 바꾸면 그 값.
  if tg_op = 'UPDATE' and new.assignee is distinct from old.assignee
     and coalesce(current_setting('ksa.user_rename', true), '') <> 'on'
     and old.field_done and old.end_manual is not null and new.end_manual is not distinct from old.end_manual
     and old.end_manual = (old.field_done_at at time zone 'Asia/Riyadh')::date and public.eff_status(old) <> '완료'
     -- Codex 102 2차: 같은 쓰기에서 「완료」를 확정했으면(시트 가져오기 일반 조사자 + '완료') 그 완료일은 남긴다.
     and not (new.manual_done and not old.manual_done) then
    new.end_manual := null;
    new.end_manual_at := now();
  end if;
  -- Codex 102 2차: 역할 판정 = field_user(계정을 꺼도 완료일·현장 완료 묶임 유지 — date_status와 같게).
  if not public.field_user(new.assignee) then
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

-- 20261116000300 app_sheet_import 본문 + 보이는 날짜와 같으면 그대로 · 현장 완료는 따로 켠다.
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
    -- Codex 102 high: 시트 날짜가 화면에 보이는 날짜와 같으면 사람 날짜·시각을 건드리지 않는다(내보낸 시트를 그대로 다시 가져와도
    -- 자동 시작일이 사람 날짜로 바뀌며 시각이 올라가 앞서 고른 「완료」를 이기지 않게).
    if v_new_start is not distinct from public.eff_start(v_boundary) then v_new_start := v_boundary.start_manual; end if;
    if v_new_end is not distinct from public.eff_end(v_boundary) then v_new_end := v_boundary.end_manual; end if;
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
    -- 102차: 현장 조사자 바운더리의 '완료' = 현장 완료(아래 따로 켬, 트리거가 완료일과 묶는다). 사람 완료(manual_done)는 안 켠다.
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
        status_auto = case when v_row.status = '진행중' then '진행중' else status_auto end,
        status_auto_at = case when v_row.status = '진행중' and status_auto is distinct from '진행중' then now()
                              else status_auto_at end
      where city_id = p_city and bid = v_row.bid;
    -- Codex 102 medium: 현장 완료는 담당을 바꾼 쓰기 뒤에 따로 켠다(같은 쓰기면 담당 바뀜 트리거가 바로 끈다). 이미 켜져 있으면 그대로.
    if v_field then
      update public.boundaries set field_done = true,
          field_done_at = case when v_new_end is not null then (v_new_end + time '12:00') at time zone 'Asia/Riyadh' else now() end,
          field_done_by = p_actor
        where city_id = p_city and bid = v_row.bid and not field_done;
    end if;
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
