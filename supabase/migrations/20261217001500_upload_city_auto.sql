-- 12-17 사용자 「class="today" 이 요소도 도시별로 보여지게 … 해당 도시인 걸 판별할 때는 gpslog나 없으면 rst를 비교해서 해주고,
-- 영상 조사db는 차라리 올릴 때 지역 넣을 수 있게 해줘. 마지막 입력한 도시 쭉 기억되게」
-- 1) 조사DB complete 때 Edge가 GPSLog(없으면 rst) 좌표를 몇 개 뽑아 보낸다 → 도시마다 바운더리 범위(경위도 상자)에 든 점이 가장 많은 도시를
--    그날 upload_city로 적는다(웹 [조사DB 올리기]로 고른 도시보다 실제 좌표가 이긴다). 못 정하면 그대로 둔다.
-- 2) 영상조사DB는 업로더가 고른 도시(city_id)를 같이 적는다.
-- 3) city_day = 도시 화면 「제출」 줄에 보일 사람·영상 — 그날 그 도시에 올린 사람 + (현장 명단이 있으면 명단, 없으면 마지막으로 이 도시에서 일한 사람·어디서도 안 한 사람).

-- 도시마다 바운더리 폴리곤 점의 경위도 상자. 폴리곤 모양이 [[[x,y],…],…](링 목록)인 것만.
create or replace function public.city_boxes()
returns table (city_id bigint, x0 float8, x1 float8, y0 float8, y1 float8)
language sql stable security definer set search_path = public as $$
  select b.city_id, min((pt->>0)::float8), max((pt->>0)::float8), min((pt->>1)::float8), max((pt->>1)::float8)
  from public.boundaries as b
  cross join lateral jsonb_array_elements(case when jsonb_typeof(b.polygon) = 'array' then b.polygon else '[]'::jsonb end) as ring
  cross join lateral jsonb_array_elements(case when jsonb_typeof(ring) = 'array' then ring else '[]'::jsonb end) as pt
  where jsonb_typeof(pt) = 'array' and jsonb_typeof(pt -> 0) = 'number' and jsonb_typeof(pt -> 1) = 'number'
  group by b.city_id;
$$;

-- p_points = [[lon, lat], …]. 상자를 0.02도(약 2 km) 넓혀 세고, 가장 많은 도시가 점의 20% 이상(최소 3개)이면 그 도시. 못 정하면 null.
create or replace function public.upload_city_auto(p_name text, p_day date, p_points jsonb)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  v_city bigint;
  v_hits int;
  v_n int;
begin
  if jsonb_typeof(p_points) is distinct from 'array' then return null; end if;
  v_n := jsonb_array_length(p_points);
  if v_n = 0 then return null; end if;
  select c.city_id, count(*)::int into v_city, v_hits
  from public.city_boxes() as c
  join lateral (select (p->>0)::float8 as x, (p->>1)::float8 as y from jsonb_array_elements(p_points) as p
                where jsonb_typeof(p -> 0) = 'number' and jsonb_typeof(p -> 1) = 'number') as q
    on q.x between c.x0 - 0.02 and c.x1 + 0.02 and q.y between c.y0 - 0.02 and c.y1 + 0.02
  group by c.city_id
  order by count(*) desc, c.city_id
  limit 1;
  if v_city is null or v_hits < greatest(3, ceil(v_n * 0.2)) then return null; end if;
  if not exists (select 1 from public.users where name = p_name) then return null; end if;
  insert into public.upload_city (name, day, city_id) values (p_name, p_day, v_city)
  on conflict (name, day) do update set city_id = excluded.city_id, at = now();
  return v_city;
end;
$$;

-- 2) 영상조사DB 도시
alter table public.video_uploads add column if not exists city_id bigint references public.cities (id) on delete set null;
drop function if exists public.video_upload_record(date, text);
create or replace function public.video_upload_record(p_day date, p_name text, p_city bigint default null)
returns void language sql security definer set search_path = public as $$
  insert into public.video_uploads (day, name, city_id)
  values (p_day, p_name, (select id from public.cities where id = p_city))
  on conflict (day, name) do update set at = now(), city_id = coalesce(excluded.city_id, public.video_uploads.city_id);
$$;

-- 3) 도시 화면 제출 줄
create or replace function public.city_day(p_city bigint, p_day date)
returns jsonb language sql stable security definer set search_path = public as $$
  with roster as (select name, kind from public.city_members where city_id = p_city),
  people as (
    select u.name,
      coalesce(
        (select uc.city_id from public.upload_city as uc where uc.name = u.name and uc.day = p_day),
        (select m.city_id from public.city_members as m where m.name = u.name and m.kind = 'field' order by m.id limit 1),
        (select uc.city_id from public.upload_city as uc where uc.name = u.name and uc.day < p_day order by uc.day desc limit 1)) as home,
      exists (select 1 from public.upload_city as uc where uc.name = u.name and uc.day = p_day and uc.city_id = p_city) as here_today
    from public.users as u where u.active and u.is_surveyor and not u.hidden),
  shown as (
    select p.name from people as p
    where p.here_today
       or (exists (select 1 from roster where kind = 'field') and p.name in (select name from roster where kind = 'field'))
       or (not exists (select 1 from roster where kind = 'field') and (p.home = p_city or p.home is null))
  )
  select jsonb_build_object(
    'surveyors', coalesce((select jsonb_agg(name order by name collate "C") from shown), '[]'::jsonb),
    'video_done', coalesce((select jsonb_agg(v.name order by v.name collate "C") from public.video_uploads as v
      where v.day = p_day and (v.city_id = p_city or (v.city_id is null and (
        v.name in (select name from roster) or v.name in (select name from shown)
        or (not exists (select 1 from roster)
            and not exists (select 1 from public.upload_city as uc where uc.name = v.name and uc.day <= p_day and uc.city_id <> p_city)))))), '[]'::jsonb));
$$;

-- 업로더 영상조사DB [도시] 목록
create or replace function public.city_list()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name) order by name collate "C"), '[]'::jsonb) from public.cities;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['city_list()', 'city_boxes()', 'upload_city_auto(text,date,jsonb)', 'video_upload_record(date,text,bigint)', 'city_day(bigint,date)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

select public.ai_reader_grant_all(); -- 새 칸(video_uploads.city_id)도 비서가 읽게
