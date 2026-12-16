-- 174차 영상조사 관리시트 → 영상 조사 현황(사용자 11-29, docs/superpowers/specs/2026-11-29-video-sheet-sync-design.md):
-- 영상조사DB 업로드가 끝날 때마다 도시의 시트 탭을 읽어 `완료` 줄 (조사자 p, 조사일 d, 완료일 c, 담당 작업자 w)마다
-- p가 담당한 현장 완료 바운더리 중 조사 완료일 = d 인 것만 영상 조사 완료(c, 비면 오늘). 완료만 올리고 되돌리지 않는다.
-- 이미 영상 완료인 바운더리는 날짜·영상 조사자 둘 다 그대로. 영상 조사자(video_note)는 비었을 때만 w.

alter table public.cities
  add column if not exists video_sheet_id text check (video_sheet_id is null or video_sheet_id ~ '^[A-Za-z0-9_-]{20,100}$'),
  add column if not exists video_sheet_gid bigint check (video_sheet_gid is null or video_sheet_gid >= 0);

create function public.app_city_video_sheet(p_actor text, p_city bigint)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_city public.cities;
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  select * into v_city from public.cities where id = p_city;
  if not found then raise exception 'not_found'; end if;
  return jsonb_build_object('sheet_id', v_city.video_sheet_id, 'gid', v_city.video_sheet_gid);
end;
$$;

-- 둘 다 null = 끊기. 하나만 null이면 bad_request.
create function public.app_city_set_video_sheet(p_actor text, p_city bigint, p_sheet_id text, p_gid bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  if (p_sheet_id is null) <> (p_gid is null) or (p_sheet_id is not null and p_sheet_id !~ '^[A-Za-z0-9_-]{20,100}$') or p_gid < 0 then
    raise exception 'bad_request';
  end if;
  update public.cities set video_sheet_id = p_sheet_id, video_sheet_gid = p_gid where id = p_city;
  if not found then raise exception 'not_found'; end if;
  return jsonb_build_object('sheet_id', p_sheet_id, 'gid', p_gid);
end;
$$;

-- 업로드 끝 연동이 돌 도시들(service_role).
create function public.video_sheet_targets()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('city_id', id, 'sheet_id', video_sheet_id, 'gid', video_sheet_gid) order by id), '[]'::jsonb)
    from public.cities where video_sheet_id is not null and video_sheet_gid is not null;
$$;

-- 반영: p_rows = [{p, d, c?, w?}] (d·c = 'YYYY-MM-DD'). 조사 완료일 = web video.js videoRows의 현장 완료일과 같은 뜻.
create function public.app_video_sheet_apply(p_city bigint, p_rows jsonb, p_today date)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_applied text[];
begin
  if p_today is null or jsonb_typeof(coalesce(p_rows, '[]'::jsonb)) <> 'array' then raise exception 'bad_request'; end if;
  with r as (
    select x->>'p' as p, (x->>'d')::date as d,
           coalesce(case when x->>'c' ~ '^\d{4}-\d{2}-\d{2}$' then (x->>'c')::date end, p_today) as c,
           nullif(left(btrim(coalesce(x->>'w', '')), 30), '') as w
      from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) as x
     where jsonb_typeof(x) = 'object' and coalesce(x->>'p', '') <> '' and x->>'d' ~ '^\d{4}-\d{2}-\d{2}$'
  ), hit as (
    select distinct on (v.bid) v.bid, r.c, r.w
      from public.v_boundaries as v join r on r.p = v.assignee
     where v.city_id = p_city and v.field_done and not v.video_done and public.is_field(v.assignee)
       and coalesce(v.end_date, (v.field_done_at at time zone 'Asia/Riyadh')::date) = r.d
     order by v.bid, r.c
  ), u as (
    update public.boundaries as b
       set video_done = true, video_done_at = hit.c, video_done_by = '영상시트',
           video_note = case when coalesce(b.video_note, '') = '' and hit.w is not null then hit.w else b.video_note end,
           video_note_by = case when coalesce(b.video_note, '') = '' and hit.w is not null then '영상시트' else b.video_note_by end,
           video_note_at = case when coalesce(b.video_note, '') = '' and hit.w is not null then now() else b.video_note_at end
      from hit
     where b.city_id = p_city and b.bid = hit.bid
    returning b.bid
  )
  select coalesce(array_agg(u.bid order by u.bid), '{}') into v_applied from u;
  return jsonb_build_object('applied', to_jsonb(v_applied));
end;
$$;

-- 연동 기록(실패는 [실패 로그]에).
create table if not exists public.video_sheet_runs (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  city_id bigint references public.cities (id) on delete cascade,
  applied int not null default 0,
  error text check (length(error) <= 1000)
);
alter table public.video_sheet_runs enable row level security;

create function public.video_sheet_record(p_city bigint, p_applied int, p_error text)
returns void language sql security definer set search_path = public as $$
  insert into public.video_sheet_runs (city_id, applied, error) values (p_city, coalesce(p_applied, 0), left(p_error, 1000));
  delete from public.video_sheet_runs where at < now() - interval '400 days';
$$;

revoke all on function public.app_city_video_sheet(text, bigint) from public, anon, authenticated;
revoke all on function public.app_city_set_video_sheet(text, bigint, text, bigint) from public, anon, authenticated;
revoke all on function public.video_sheet_targets() from public, anon, authenticated;
revoke all on function public.app_video_sheet_apply(bigint, jsonb, date) from public, anon, authenticated;
revoke all on function public.video_sheet_record(bigint, int, text) from public, anon, authenticated;
grant execute on function public.app_city_video_sheet(text, bigint) to service_role;
grant execute on function public.app_city_set_video_sheet(text, bigint, text, bigint) to service_role;
grant execute on function public.video_sheet_targets() to service_role;
grant execute on function public.app_video_sheet_apply(bigint, jsonb, date) to service_role;
grant execute on function public.video_sheet_record(bigint, int, text) to service_role;

-- 20261129000200 app_failure_log + '영상 시트'
create or replace function public.app_failure_log(p_actor text, p_days int)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  since timestamptz := now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 365)));
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return coalesce((select jsonb_agg(x order by x->>'at' desc) from (
    select to_jsonb(t) x from (
      select coalesce(updated_at, created_at) at, 'iWizard' source,
             format('#%s · %s · %s · %s', id, day, array_to_string(names, ', '), case status when 'failed' then '실패' else '확인 필요' end || coalesce(' (' || stage || ')', '')) title,
             error message, detail
        from public.iwizard_requests where status in ('failed', 'needs_review') and coalesce(updated_at, created_at) >= since
      union all
      select coalesce(finished_at, requested_at), '계산', format('%s · %s', day, coalesce(reason, '')), error, null
        from public.compute_runs where status = 'failed' and coalesce(finished_at, requested_at) >= since
      union all
      select coalesce(finished_at, requested_at), 'ETC 병합', day::text, error, null
        from public.etc_merges where status = '실패' and coalesce(finished_at, requested_at) >= since
      union all
      select coalesce(finished_at, requested_at), '통제정보', day::text, error, null
        from public.control_info_runs where status = '실패' and coalesce(finished_at, requested_at) >= since
      union all
      select at, 'API 웹훅', format('%s · HTTP %s', coalesce(event, ''), coalesce(status::text, '-')), error, null
        from public.api_webhook_log where error is not null and at >= since
      union all
      select r.at, '영상 시트', coalesce(c.name, r.city_id::text), r.error, null
        from public.video_sheet_runs as r left join public.cities as c on c.id = r.city_id
       where r.error is not null and r.at >= since
    ) t order by t.at desc limit 300
  ) s), '[]'::jsonb);
end;
$$;

-- 처음 한 번(사용자 「지금 완료된 것들은 26일 영상 조사 완료로 해서 전부 반영 … 담당 작업자를 영상 조사자로」):
-- 제다(id 11)에 시트 주소 저장 + 11-29 시트의 `완료` 줄 19개를 완료일 2026-11-26으로. 제다가 아니면(테스트 DB) 아무것도 안 함.
do $$
begin
  if exists (select 1 from public.cities where id = 11 and name = '제다') then
    update public.cities set video_sheet_id = '1dAyO2geiUvCW1jMbEygrf2iovtbpu87odeXbhxPkwx0', video_sheet_gid = 603848338 where id = 11;
    perform public.app_video_sheet_apply(11, (select jsonb_agg(jsonb_build_object('p', p, 'd', d, 'c', '2026-11-26', 'w', w)) from (values
      ('말릭1', '2026-11-12', '정범구'), ('우스만', '2026-11-12', '배준호'), ('우스만', '2026-11-13', '배준호'),
      ('우스만', '2026-11-14', '배준호'), ('말릭2', '2026-11-17', '김봉근'), ('말릭1', '2026-11-17', '맹수영'),
      ('우스만', '2026-11-17', '배준호'), ('말릭2', '2026-11-18', '김봉근'), ('갈립', '2026-11-18', '이광수'),
      ('말릭1', '2026-11-18', '맹수영'), ('우스만', '2026-11-18', '최호진'), ('말릭2', '2026-11-19', '김택한'),
      ('갈립', '2026-11-19', '이광수'), ('우스만', '2026-11-19', '최호진'), ('말릭1', '2026-11-19', '맹수영'),
      ('말릭2', '2026-11-20', '김택한'), ('갈립', '2026-11-20', '이광수'), ('우스만', '2026-11-20', '배준호'),
      ('갈립', '2026-11-21', '이광수')) as t(p, d, w)), '2026-11-26');
  end if;
end;
$$;
