-- 34차(사용자 요청 2026-11-07 "통제정보 내려받기 버튼"): SDI 굴착(공사구간) 통제정보를 매일 받아 도시별 SHP zip으로.
-- 러너(ci/digging.py, GitHub Actions ubuntu)가 OCI(PAR)에서 ref/digging/current/*.gpkg를 받아 진행 중 공사만 골라 도시마다 자르고
-- Drive KSA_조사관리/시스템/통제정보/{YYYYMMDD}/{도시}_공사구간_{YYYYMMDD}.zip으로 올린 뒤 여기 기록한다(지우지 않고 쌓는다).
-- PAR(OCI 읽기 링크)는 관리자가 [설정]에서 넣는다 — 서비스 키로만 읽고, 화면에는 절대 돌려주지 않는다(저장 시각만).
-- 기존 함수는 다시 정의하지 않는다.
create table public.control_info_par (
  id int primary key default 1 check (id = 1),
  url text not null,
  saved_at timestamptz not null default now(),
  saved_by text
);
alter table public.control_info_par enable row level security;
revoke all on public.control_info_par from public, anon, authenticated;

-- 실행 한 번(= 리야드 날짜 하나). 같은 날 다시 돌면 덮는다. source_* = 그때 OCI 원본(release = ref/_release.json completed_at,
-- md5 = manifest의 gpkg md5) — 대조·로그용(원본이 그대로여도 필터는 날짜에 따라 달라 날마다 다시 거른다, 리뷰 I2).
-- total = 원본 건수, kept = 진행 중으로 남은 건수.
create table public.control_info_runs (
  day date primary key,
  status text not null check (status in ('대기', '받는 중', '완료', '실패')),
  error text,
  source_release text,
  source_md5 text,
  total int,
  kept int,
  requested_at timestamptz not null default now(),
  finished_at timestamptz
);
alter table public.control_info_runs enable row level security;
revoke all on public.control_info_runs from public, anon, authenticated;

-- 도시마다 그날 결과. '완료' = 파일 있음(file_id = Drive 파일 id — 내려받기가 이 id로 바로 읽는다), '없음' = 진행 중 공사 0건,
-- '실패' = 이 도시만 실패(error). 같은 날 다시 돌린 '실패'는 그날의 '완료'·'없음'을 내리지 않는다(control_info_record, 리뷰 I1).
create table public.control_info (
  day date not null,
  city_id bigint not null references public.cities on delete cascade,
  status text not null check (status in ('완료', '실패', '없음')),
  count int,
  file_name text,
  file_id text,
  size bigint,
  source_release text,
  source_md5 text,
  error text,
  finished_at timestamptz not null default now(),
  primary key (day, city_id)
);
alter table public.control_info enable row level security;
revoke all on public.control_info from public, anon, authenticated;
create index control_info_city_day on public.control_info (city_id, day desc);

-- PAR 모양 — ci/digging.py PAR_RE·control_info.ts PAR_RE와 같다(RIPC_daily fetch_ripc.py와 같은 버킷 prod_partner_common).
create function public.control_info_par_ok(p_url text)
returns boolean
language sql
immutable
set search_path = public
as $$
  select p_url is not null and length(p_url) <= 1000
     and p_url ~ '^https://[A-Za-z0-9.-]+\.oci\.customer-oci\.com/p/[^/[:space:]<>|]+/n/[^/[:space:]<>|]+/b/prod_partner_common/o/$';
$$;

-- 관리자: PAR 저장(덮어씀). 돌려주는 것은 저장 시각뿐.
create function public.app_control_info_par_set(p_actor text, p_url text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not public.control_info_par_ok(p_url) then
    raise exception 'bad_request';
  end if;
  insert into public.control_info_par (id, url, saved_at, saved_by) values (1, p_url, now(), p_actor)
  on conflict (id) do update set url = excluded.url, saved_at = now(), saved_by = p_actor;
  return jsonb_build_object('saved_at', now());
end;
$$;

-- 관리자 [설정] 칸: PAR 설정 여부·저장 시각 + 마지막 실행(오류 글 포함). URL은 절대 안 준다.
create function public.app_control_info_admin(p_actor text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_par public.control_info_par;
  v_run public.control_info_runs;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select * into v_par from public.control_info_par where id = 1;
  select * into v_run from public.control_info_runs order by day desc limit 1;
  return jsonb_build_object(
    'par_set', v_par.id is not null, 'par_saved_at', v_par.saved_at,
    'run', case when v_run.day is null then null else jsonb_build_object(
      'day', v_run.day, 'status', v_run.status, 'error', v_run.error, 'total', v_run.total, 'kept', v_run.kept,
      'requested_at', v_run.requested_at, 'finished_at', v_run.finished_at) end);
end;
$$;

-- 관리자 [지금 받기]: 오늘 실행을 '대기'로. 이미 대기·받는 중이고 30분 안이면 conflict(연타 막기).
create function public.app_control_info_request(p_actor text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_day date := (now() at time zone 'Asia/Riyadh')::date;
  v_row public.control_info_runs;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select * into v_row from public.control_info_runs where day = v_day for update;
  if found and v_row.status in ('대기', '받는 중') and v_row.requested_at > now() - interval '30 minutes' then
    raise exception 'conflict';
  end if;
  insert into public.control_info_runs as r (day, status, requested_at) values (v_day, '대기', now())
  on conflict (day) do update set status = '대기', error = null, requested_at = now(), finished_at = null;
  return v_day::text;
end;
$$;

-- ---- 러너(서비스 키) ----

-- PAR 원문 — 러너만. 없으면 null.
create function public.control_info_par()
returns text
language sql
security definer
set search_path = public
as $$
  select url from public.control_info_par where id = 1;
$$;

-- 도시와 바운더리 폴리곤([[[lon,lat],…],…] ring 목록) — 바운더리가 없는 도시는 빠진다.
create function public.control_info_cities()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'polygons', p.polys) order by c.id), '[]')
    from public.cities as c
    join lateral (select jsonb_agg(b.polygon) as polys from public.boundaries as b where b.city_id = c.id) as p on p.polys is not null;
$$;

-- 마지막 '완료' 실행의 원본(release·md5) — 러너가 "원본 갱신 없음(필터만 다시)"를 로그에 남기는 데만 쓴다.
create function public.control_info_last()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'release', (select source_release from public.control_info_runs where status = '완료' order by day desc limit 1),
    'md5', (select source_md5 from public.control_info_runs where status = '완료' order by day desc limit 1));
$$;

-- 그 날 실행 상태 + 그 날 결과('완료'·'없음')가 있는 도시 id — 두 번째 cron(09:30)이 "오늘 이미 완료"면 건너뛴다(리뷰 m8).
create function public.control_info_today(p_day date)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'status', (select status from public.control_info_runs where day = p_day),
    'cities', coalesce((select jsonb_agg(city_id order by city_id) from public.control_info
                         where day = p_day and status in ('완료', '없음')), '[]'));
$$;

create function public.control_info_run_start(p_day date)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_day is null then
    raise exception 'bad_request';
  end if;
  insert into public.control_info_runs as r (day, status) values (p_day, '받는 중')
  on conflict (day) do update set status = '받는 중', error = null, finished_at = null;
end;
$$;

-- 실행 끝: 실행 행 + 도시 행들을 한 번에. p_cities = [{city_id, status, count, file_name, file_id, size, error}]. 같은 날·도시는 덮되,
-- 그날 이미 '완료'·'없음'(진짜 결과)인 행을 '실패'로 내리지는 않는다 — 파일을 가리키는 id를 잃지 않게(리뷰 I1). 지운 도시는 건너뛴다.
create function public.control_info_record(
  p_day date, p_status text, p_error text, p_release text, p_md5 text, p_total int, p_kept int, p_cities jsonb
)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_c jsonb;
  v_n int := 0;
begin
  if p_day is null or p_status is null or p_status not in ('완료', '실패')
     or p_cities is null or jsonb_typeof(p_cities) <> 'array' then
    raise exception 'bad_request';
  end if;
  insert into public.control_info_runs as r (day, status, error, source_release, source_md5, total, kept, finished_at)
  values (p_day, p_status, left(p_error, 500), p_release, p_md5, p_total, p_kept, now())
  on conflict (day) do update set status = excluded.status, error = excluded.error, source_release = excluded.source_release,
    source_md5 = excluded.source_md5, total = excluded.total, kept = excluded.kept, finished_at = now();
  for v_c in select * from jsonb_array_elements(p_cities) loop
    if (v_c->>'status') is null or (v_c->>'status') not in ('완료', '실패', '없음')
       or ((v_c->>'status') = '완료' and (v_c->>'file_id') is null) then
      raise exception 'bad_request';
    end if;
    if exists (select 1 from public.cities where id = (v_c->>'city_id')::bigint) then
      insert into public.control_info as ci (day, city_id, status, count, file_name, file_id, size, source_release, source_md5, error, finished_at)
      values (p_day, (v_c->>'city_id')::bigint, v_c->>'status', (v_c->>'count')::int, v_c->>'file_name', v_c->>'file_id',
              (v_c->>'size')::bigint, p_release, p_md5, left(v_c->>'error', 500), now())
      on conflict (day, city_id) do update set status = excluded.status, count = excluded.count, file_name = excluded.file_name,
        file_id = excluded.file_id, size = excluded.size, source_release = excluded.source_release, source_md5 = excluded.source_md5,
        error = excluded.error, finished_at = now()
      where ci.status not in ('완료', '없음') or excluded.status in ('완료', '없음');
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end;
$$;

-- 워크플로가 Python 밖에서 끝났을 때(설치 실패·시간 초과·취소) 또는 [지금 받기] 보내기 실패: 그 날(p_day = 오늘)의 '대기'·'받는 중' →
-- '실패'. 다른 날은 건드리지 않는다(리뷰 m6).
create function public.control_info_abort(p_day date, p_error text)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
begin
  if p_day is null or p_error is null then
    raise exception 'bad_request';
  end if;
  update public.control_info_runs set status = '실패', error = left(p_error, 500), finished_at = now()
   where day = p_day and status in ('대기', '받는 중');
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- ---- 화면(활성 사용자 누구나) ----

-- 도시 버튼 상태: latest = 가장 최근 '완료'·'없음' 행(파일 기준일), days = 파일이 있는 날 [{day,count,size,file_name}](최근 순, 최대 366),
-- run = 마지막 실행(오류 글은 관리자에게만 — 'PAR 만료'는 누구에게나 보인다: 조사자가 관리자에게 알리게).
create function public.app_control_info_status(p_actor text, p_city bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_last public.control_info;
  v_run public.control_info_runs;
begin
  v_me := public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  if p_city is null then
    raise exception 'bad_request';
  end if;
  select * into v_last from public.control_info where city_id = p_city and status in ('완료', '없음') order by day desc limit 1;
  select * into v_run from public.control_info_runs order by day desc limit 1;
  return jsonb_build_object(
    'city_id', p_city,
    'latest', case when v_last.day is null then null else jsonb_build_object(
      'day', v_last.day, 'status', v_last.status, 'count', v_last.count, 'file_name', v_last.file_name, 'size', v_last.size) end,
    'days', coalesce((select jsonb_agg(jsonb_build_object('day', d.day, 'count', d.count, 'size', d.size, 'file_name', d.file_name)
                       order by d.day desc) from (select * from public.control_info
                       where city_id = p_city and status = '완료' order by day desc limit 366) as d), '[]'),
    'run', case when v_run.day is null then null else jsonb_build_object(
      'day', v_run.day, 'status', v_run.status, 'finished_at', v_run.finished_at,
      'error', case when (v_me->>'is_admin')::boolean or v_run.error = 'PAR 만료' then v_run.error end) end);
end;
$$;

-- 내려받기용 — 그 도시의 그날(null = 가장 최근) '완료' 파일 {file_id, size, file_name, day}. 없으면 not_found.
create function public.app_control_info_file(p_actor text, p_city bigint, p_day date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.control_info;
begin
  perform public.app_me(p_actor);
  if p_city is null then
    raise exception 'bad_request';
  end if;
  select * into v_row from public.control_info
   where city_id = p_city and status = '완료' and (p_day is null or day = p_day)
   order by day desc limit 1;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('day', v_row.day, 'file_id', v_row.file_id, 'size', v_row.size, 'file_name', v_row.file_name);
end;
$$;

revoke all on function public.control_info_par_ok(text) from public, anon, authenticated;
revoke all on function public.app_control_info_par_set(text, text) from public, anon, authenticated;
revoke all on function public.app_control_info_admin(text) from public, anon, authenticated;
revoke all on function public.app_control_info_request(text) from public, anon, authenticated;
revoke all on function public.control_info_par() from public, anon, authenticated;
revoke all on function public.control_info_cities() from public, anon, authenticated;
revoke all on function public.control_info_last() from public, anon, authenticated;
revoke all on function public.control_info_today(date) from public, anon, authenticated;
revoke all on function public.control_info_run_start(date) from public, anon, authenticated;
revoke all on function public.control_info_record(date, text, text, text, text, int, int, jsonb) from public, anon, authenticated;
revoke all on function public.control_info_abort(date, text) from public, anon, authenticated;
revoke all on function public.app_control_info_status(text, bigint) from public, anon, authenticated;
revoke all on function public.app_control_info_file(text, bigint, date) from public, anon, authenticated;
grant execute on function public.control_info_par_ok(text) to service_role;
grant execute on function public.app_control_info_par_set(text, text) to service_role;
grant execute on function public.app_control_info_admin(text) to service_role;
grant execute on function public.app_control_info_request(text) to service_role;
grant execute on function public.control_info_par() to service_role;
grant execute on function public.control_info_cities() to service_role;
grant execute on function public.control_info_last() to service_role;
grant execute on function public.control_info_today(date) to service_role;
grant execute on function public.control_info_run_start(date) to service_role;
grant execute on function public.control_info_record(date, text, text, text, text, int, int, jsonb) to service_role;
grant execute on function public.control_info_abort(date, text) to service_role;
grant execute on function public.app_control_info_status(text, bigint) to service_role;
grant execute on function public.app_control_info_file(text, bigint, date) to service_role;
