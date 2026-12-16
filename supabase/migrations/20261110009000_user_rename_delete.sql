-- 74차(사용자 요청 2026-11-10 "사용자 관리에서 각 사용자 이름 변경이랑 삭제도 할 수 있게 해줘"): 사용자 이름 바꾸기·삭제.
-- 이름은 여러 표의 식별자다 — 이름이 들어 있는 곳(이 파일이 바꾸는 범위, 2026-11-10 기준 전부):
--   FK(users.name 참조): boundaries.assignee · submissions.name · daily_km.name · daily_done.name
--   글자만: boundaries.manual_by·field_done_by·video_note_by·video_done_by · counted_links.name · assign_runs.actor·params
--   (people[].name·weeks[].people[].name)·items[].name·prev{bid: 이름} · compute_runs.requested_by · control_info_par.saved_by ·
--   api_keys.created_by · api_webhooks.created_by · login_failures.name
--   (settings·cities·plan_daily·etc_merges·control_info*·boundary_overwrite*·poly_revs엔 사람 이름이 없다.)
--   Drive(조사DB/{날짜}/{날짜}_{이름}(조사DB) · 계산용/rst/{날짜}/{이름} · ETC/{날짜}_ETC/{날짜}_{이름}_etc.db)는 Edge(user_rename)가 먼저 바꾼다.
--   토큰 = HMAC(이름 + PIN 항목)이라 이름이 바뀌면 그 사람의 모든 기기 토큰(웹·업로더 exe)이 끝난다 — 새 이름으로 다시 로그인.
-- 삭제: FK가 있어 진행중·완료 바운더리·일일 기록의 이름을 남기려면 users 행이 있어야 한다 — 기록이 남는 사람은 행을 지우지 않고
--   23차 '이름표'(placeholder: hidden·비활성·관리자 아님 = 계정 아님, 로그인·명단·조사자 목록·[사용자 관리]에 안 나옴)로 바꾼다.
--   PIN 항목은 쓸 수 없는 값으로(세션도 끝). 기록이 하나도 없으면 행을 정말 지운다. 같은 이름 [추가]는 409 placeholder_name(기록 섞임 방지).
-- 기존 함수는 boundaries_assignee_resets_field만 다시 정의한다(20261107000300_video_fix.sql 본문 + 이름 바꾸기 중엔 건너뜀).

-- 20261107000300_video_fix.sql 본문 + 이름 바꾸기(app_user_rename) 중엔 그대로 — 같은 사람이 이름만 바뀐 것이라 현장 완료를 풀면 안 된다.
create or replace function public.boundaries_assignee_resets_field() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_setting('ksa.user_rename', true) = 'on' then
    return new;
  end if;
  new.field_done := false;
  new.field_done_at := null;
  new.field_done_by := null;
  new.field_done_manual_off := false;
  return new;
end;
$$;

-- jsonb 안 객체의 "name": p_old → p_new(배열·객체 속까지). assign_runs.params·items용 — 그 안의 "name"은 모두 사람 이름이다.
create or replace function public.jsonb_rename_person(p_j jsonb, p_old text, p_new text)
returns jsonb
language plpgsql
immutable
set search_path = public
as $$
begin
  if jsonb_typeof(p_j) = 'object' then
    return coalesce((select jsonb_object_agg(e.key,
                       case when e.key = 'name' and e.value = to_jsonb(p_old) then to_jsonb(p_new)
                            else public.jsonb_rename_person(e.value, p_old, p_new) end)
                       from jsonb_each(p_j) as e), '{}'::jsonb);
  elsif jsonb_typeof(p_j) = 'array' then
    return coalesce((select jsonb_agg(public.jsonb_rename_person(a.v, p_old, p_new) order by a.i)
                       from jsonb_array_elements(p_j) with ordinality as a(v, i)), '[]'::jsonb);
  end if;
  return p_j;
end;
$$;

-- 이름 비교 키 — 대소문자·공백 무시(화면 문구 "이미 있는 이름").
create or replace function public.user_name_key(p_name text)
returns text
language sql
immutable
as $$ select lower(regexp_replace(p_name, '\s', '', 'g')) $$;

-- 이름 바꾸기 확인(아무것도 안 바꾼다). Edge가 Drive를 건드리기 전에 부르고, app_user_rename이 잠근 뒤 다시 부른다.
-- forbidden = 관리자 아님 · 본인(토큰이 끝나 화면이 끊긴다 — 다른 관리자가) · 소유자 · 관리자 계정인데 부르는 사람이 소유자 아님.
-- not_found = 없음·숨은 계정·이름표. conflict = 같은 이름(대소문자·공백 무시)이 이미 있음(이름표 = 지운 사람 기록 포함).
-- bad_request = 숨은 진짜 계정과 같은 이름(드러나지 않게 이름 규칙 오류처럼, app_user_save와 같은 규칙).
create or replace function public.app_user_rename_check(p_actor text, p_old text, p_new text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.users;
  v_hit public.users;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_new is null or length(p_new) not between 1 and 20 then
    raise exception 'bad_request';
  end if;
  select * into v_row from public.users where name = p_old;
  if not found or v_row.hidden then
    raise exception 'not_found';
  end if;
  if p_old = p_actor or v_row.is_owner or (v_row.is_admin and not public.is_owner(p_actor)) then
    raise exception 'forbidden';
  end if;
  select * into v_hit from public.users
   where name <> p_old and public.user_name_key(name) = public.user_name_key(p_new)
   order by hidden and not placeholder desc limit 1;
  if found and v_hit.hidden and not v_hit.placeholder then
    raise exception 'bad_request';
  end if;
  if found then
    raise exception 'conflict';
  end if;
  return jsonb_build_object('name', p_old, 'new_name', p_new);
end;
$$;

-- 이름 바꾸기 — 함수 하나 = 트랜잭션 하나: 위 목록의 모든 이름을 함께 바꾸거나(성공) 하나도 안 바꾼다(raise).
-- FK에 on update cascade가 없어 새 이름 행을 먼저 만들고(열 전부 복사) 참조를 옮긴 뒤 옛 행을 지운다.
-- 같은 이름이면(재시도) 바꾸는 것 없이 그대로 돌려준다.
create or replace function public.app_user_rename(p_actor text, p_old text, p_new text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.users;
  v_b int; v_s int; v_k int; v_d int; v_c int; v_r int;
begin
  if p_old = p_new and exists (select 1 from public.users where name = p_new and not hidden) and public.is_admin(p_actor) then
    return public.app_user_row(p_new) || jsonb_build_object('old_name', p_old, 'changed', false);
  end if;
  select * into v_row from public.users where name = p_old for update;
  perform public.app_user_rename_check(p_actor, p_old, p_new);

  insert into public.users select * from jsonb_populate_record(null::public.users, to_jsonb(v_row) || jsonb_build_object('name', p_new));

  perform set_config('ksa.user_rename', 'on', true); -- 담당자 바뀜 트리거가 현장 완료를 풀지 않게(같은 사람)
  update public.boundaries set
      assignee = case when assignee = p_old then p_new else assignee end,
      manual_by = case when manual_by = p_old then p_new else manual_by end,
      field_done_by = case when field_done_by = p_old then p_new else field_done_by end,
      video_note_by = case when video_note_by = p_old then p_new else video_note_by end,
      video_done_by = case when video_done_by = p_old then p_new else video_done_by end
    where p_old in (assignee, manual_by, field_done_by, video_note_by, video_done_by);
  get diagnostics v_b = row_count;
  perform set_config('ksa.user_rename', 'off', true);

  update public.submissions set name = p_new where name = p_old;
  get diagnostics v_s = row_count;
  update public.daily_km set name = p_new where name = p_old;
  get diagnostics v_k = row_count;
  update public.daily_done set name = p_new where name = p_old;
  get diagnostics v_d = row_count;
  update public.counted_links set name = p_new where name = p_old;
  get diagnostics v_c = row_count;

  update public.assign_runs set
      actor = case when actor = p_old then p_new else actor end,
      params = public.jsonb_rename_person(params, p_old, p_new),
      items = public.jsonb_rename_person(items, p_old, p_new),
      -- prev 값: 옛 모양 "이름" 또는 20261104000300 이후 {"assignee": 이름, "week": n}
      prev = coalesce((select jsonb_object_agg(e.key, case
                           when e.value = to_jsonb(p_old) then to_jsonb(p_new)
                           when jsonb_typeof(e.value) = 'object' and e.value -> 'assignee' = to_jsonb(p_old)
                             then jsonb_set(e.value, '{assignee}', to_jsonb(p_new))
                           else e.value end)
                         from jsonb_each(prev) as e), prev)
    where actor = p_old or params::text like '%' || to_jsonb(p_old)::text || '%'
       or items::text like '%' || to_jsonb(p_old)::text || '%' or prev::text like '%' || to_jsonb(p_old)::text || '%';
  get diagnostics v_r = row_count;

  update public.compute_runs set requested_by = p_new where requested_by = p_old;
  update public.control_info_par set saved_by = p_new where saved_by = p_old;
  update public.api_keys set created_by = p_new where created_by = p_old;
  update public.api_webhooks set created_by = p_new where created_by = p_old;
  delete from public.login_failures where name = p_new;
  update public.login_failures set name = p_new where name = p_old;

  delete from public.users where name = p_old;

  return public.app_user_row(p_new) || jsonb_build_object('old_name', p_old, 'changed', true, 'moved', jsonb_build_object(
    'boundaries', v_b, 'submissions', v_s, 'daily_km', v_k, 'daily_done', v_d, 'counted_links', v_c, 'assign_runs', v_r));
end;
$$;

-- 삭제 확인 대화상자의 숫자: 그 사람 담당 바운더리의 보이는 상태(v_boundaries.status)별 개수.
create or replace function public.app_user_delete_info(p_actor text, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.users where name = p_name and not hidden) then
    raise exception 'not_found';
  end if;
  return (select jsonb_build_object('name', p_name,
                   'planned', count(*) filter (where b.status = '진행예정'),
                   'doing', count(*) filter (where b.status = '진행중'),
                   'done', count(*) filter (where b.status = '완료'))
            from public.v_boundaries as b where b.assignee = p_name);
end;
$$;

-- 삭제 — 트랜잭션 하나. p_confirm = 화면에 그대로 친 이름(같아야). 본인·소유자·마지막 활성 관리자는 안 됨, 관리자 계정은 소유자만.
-- 진행예정 바운더리 → 미배정(assignee·week null, 트리거가 현장 완료도 푼다). 진행중·완료·일일 기록·제출·센 링크·Drive는 그대로.
-- 기록(FK 참조)이 남으면 행 = 이름표로, 없으면 행 삭제. 로그인 실패 기록은 지운다.
create or replace function public.app_user_delete(p_actor text, p_name text, p_confirm text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.users;
  v_planned int;
  v_doing int;
  v_done int;
  v_kept boolean;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select * into v_row from public.users where name = p_name for update;
  if not found or v_row.hidden then
    raise exception 'not_found';
  end if;
  if p_name = p_actor then
    raise exception 'conflict';
  end if;
  if v_row.is_owner or (v_row.is_admin and not public.is_owner(p_actor)) then
    raise exception 'forbidden';
  end if;
  if v_row.active and v_row.is_admin
     and not exists (select 1 from public.users where name <> p_name and active and is_admin) then
    raise exception 'conflict';
  end if;
  if p_confirm is distinct from p_name then
    raise exception 'bad_request';
  end if;

  select count(*) filter (where b.status = '진행중'), count(*) filter (where b.status = '완료')
    into v_doing, v_done from public.v_boundaries as b where b.assignee = p_name;
  update public.boundaries as b set assignee = null, week = null
    from public.v_boundaries as v
   where v.city_id = b.city_id and v.bid = b.bid and v.status = '진행예정' and b.assignee = p_name;
  get diagnostics v_planned = row_count;

  delete from public.login_failures where name = p_name;
  v_kept := exists (select 1 from public.boundaries where assignee = p_name)
         or exists (select 1 from public.submissions where name = p_name)
         or exists (select 1 from public.daily_km where name = p_name)
         or exists (select 1 from public.daily_done where name = p_name);
  if v_kept then
    update public.users set active = false, hidden = true, placeholder = true, is_admin = false, is_owner = false,
                            is_surveyor = true, is_field = false, pin_entry = '!deleted'
     where name = p_name;
  else
    delete from public.users where name = p_name;
  end if;
  return jsonb_build_object('deleted', p_name, 'unassigned', v_planned, 'doing', v_doing, 'done', v_done, 'kept_name', v_kept);
end;
$$;

-- 20261104000900_kind_period.sql app_assign_undo 본문 + 되돌릴 담당자가 이제 활성 사용자가 아니면(74차 삭제 — 이름표·지운 행) 그 바운더리는
-- 미배정으로(지운 행이면 FK 오류, 이름표면 계정 없는 사람에게 배정되던 것). 그 개수 = unassigned_deleted(1 이상일 때만 — 화면 "삭제된 조사자 N개는 미배정으로 되돌렸습니다").
create or replace function public.app_assign_undo(p_actor text, p_city bigint, p_run bigint default null)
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
  v_name text;
  v_week int;
  v_restored int := 0;
  v_skipped int := 0;
  v_gone int := 0;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;

  select * into v_run from public.assign_runs
   where city_id = p_city and undone_at is null
   order by id desc limit 1 for update;
  if p_run is not null and v_run.id is distinct from p_run then
    raise exception 'stale'; -- 그 run이 이미 되돌려졌거나 다른 run이 그 뒤에 있다
  end if;
  if not found then
    return jsonb_build_object('restored', 0, 'skipped', 0);
  end if;

  for v_item in select * from jsonb_to_recordset(v_run.items) as x(bid text, name text) order by x.bid loop
    select * into v_row from public.boundaries where city_id = p_city and bid = v_item.bid for update;
    if found and v_row.assignee = v_item.name then
      v_prev := v_run.prev -> v_item.bid;
      if jsonb_typeof(v_prev) = 'object' then
        v_name := v_prev ->> 'assignee';
        v_week := (v_prev ->> 'week')::int;
      else
        v_name := v_run.prev ->> v_item.bid;
        v_week := v_row.week;
      end if;
      if v_name is not null and not exists (select 1 from public.users where name = v_name and active and not hidden) then
        v_name := null;
        v_week := null;
        v_gone := v_gone + 1;
      end if;
      update public.boundaries set assignee = v_name, week = v_week where city_id = p_city and bid = v_item.bid;
      v_restored := v_restored + 1;
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  update public.assign_runs set undone_at = now() where id = v_run.id;

  -- unassigned_deleted는 있을 때만(옛 응답 모양 그대로)
  return jsonb_build_object('restored', v_restored, 'skipped', v_skipped)
      || case when v_gone > 0 then jsonb_build_object('unassigned_deleted', v_gone) else '{}'::jsonb end;
end;
$$;

revoke all on function public.jsonb_rename_person(jsonb, text, text) from public, anon, authenticated;
revoke all on function public.user_name_key(text) from public, anon, authenticated;
revoke all on function public.app_user_rename_check(text, text, text) from public, anon, authenticated;
revoke all on function public.app_user_rename(text, text, text) from public, anon, authenticated;
revoke all on function public.app_user_delete_info(text, text) from public, anon, authenticated;
revoke all on function public.app_user_delete(text, text, text) from public, anon, authenticated;
grant execute on function public.app_user_rename_check(text, text, text) to service_role;
grant execute on function public.app_user_rename(text, text, text) to service_role;
grant execute on function public.app_user_delete_info(text, text) to service_role;
grant execute on function public.app_user_delete(text, text, text) to service_role;
