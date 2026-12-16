-- 76차(사용자 "제다투입인원.xlsx … 날짜 별, 조사자별로 워킹데이랑 골목길 조사, 메인도로 조사가 나와있어. 이 시트를 클라우드에 올리고
-- 자동배분 스케줄 짤 때 기반으로"): 도시마다 투입 계획표 — 사람 × 날 = 메인도로(main) | 골목길(alley). 칸이 없는 날 = 쉼.
-- 웹이 엑셀을 읽어(lib/xlsx.js·lib/workplan.js) 이름을 그 도시 조사자와 맞춘 줄만 보낸다. 이름은 users를 참조하지 않는다(글자 그대로 — 74차 이름 바꾸기는 아래에서 함께 바꾼다,
-- 삭제한 사람의 줄은 남아도 명단에 없어 안 쓰인다). app_work_schedule_set = 관리자, 그 도시 계획표를 통째로(함수 하나 = 트랜잭션 하나).
create table public.work_schedule (
  city_id bigint references public.cities on delete cascade,
  name text check (length(name) between 1 and 20),
  day date,
  kind text not null check (kind in ('main', 'alley')),
  uploaded_at timestamptz not null default now(),
  file_name text,
  primary key (city_id, name, day)
);
alter table public.work_schedule enable row level security;
revoke all on public.work_schedule from public, anon, authenticated;

-- p_rows = [{name, day, kind}] (Edge가 모양·날짜·중복을 먼저 본다). [] = 계획표 지우기. 돌려주는 값 = {count}.
create function public.app_work_schedule_set(p_actor text, p_city bigint, p_rows jsonb, p_file text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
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
  delete from public.work_schedule where city_id = p_city;
  insert into public.work_schedule (city_id, name, day, kind, file_name)
    select p_city, r->>'name', (r->>'day')::date, r->>'kind', p_file from jsonb_array_elements(p_rows) as r;
  get diagnostics v_n = row_count;
  return jsonb_build_object('count', v_n);
end;
$$;
revoke all on function public.app_work_schedule_set(text, bigint, jsonb, text) from public, anon, authenticated;
grant execute on function public.app_work_schedule_set(text, bigint, jsonb, text) to service_role;

-- {uploaded_at, file_name, rows: [{name, day, kind}] 이름·날짜 순} — 계획표가 없으면 {uploaded_at: null, file_name: null, rows: []}. 활성 사용자 누구나.
create function public.app_work_schedule_get(p_actor text, p_city bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  if not exists (select 1 from public.cities as c where c.id = p_city) then
    raise exception 'not_found';
  end if;
  return jsonb_build_object(
    'uploaded_at', (select max(w.uploaded_at) from public.work_schedule as w where w.city_id = p_city),
    'file_name', (select max(w.file_name) from public.work_schedule as w where w.city_id = p_city),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('name', w.name, 'day', w.day, 'kind', w.kind) order by w.name collate "C", w.day)
        from public.work_schedule as w where w.city_id = p_city), '[]'::jsonb));
end;
$$;
revoke all on function public.app_work_schedule_get(text, bigint) from public, anon, authenticated;
grant execute on function public.app_work_schedule_get(text, bigint) to service_role;

-- 이름 바꾸기(74차 20261110009000의 정의 그대로 + 투입 계획표 이름도 함께) — 계획표 이름이 옛 이름으로 남으면 그 사람 근무일이 사라진다.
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
  update public.work_schedule set name = p_new where name = p_old; -- 76차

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

