-- 97차(사용자 2026-11-14 "_link.dat은 도시 만들 때 올리니까 그것만 사용해 … 도시 탭마다 도시를 달아놓으면 되잖아", 하루 한 도시):
-- 도시 탭의 [조사DB 올리기]를 누르면 그 조사자의 그날(리야드 오늘) '올리는 도시'를 적는다(사람·날마다 한 줄, 그날 마지막 것이 이김).
-- Codex 리뷰: 사람마다 한 줄이면 지난 날 다시 올리기에 오늘 도시가 붙는다 → 날짜로 묶는다. complete가 그날 이 도시의
-- network_md5(도시 만들 때 올린 _link.dat)를 link_md5.txt로 쓴다 — 조사자 PC의 _link.dat(exe가 D: 조사도우미에서 찾던 것)은 안 쓴다.
create table public.upload_city (
  name text not null,
  day date not null,
  city_id bigint not null references public.cities (id) on delete cascade,
  at timestamptz not null default now(),
  primary key (name, day)
);
alter table public.upload_city enable row level security; -- 정책 없음 = service_role만

-- p_name = 올릴 조사자(본인이면 p_actor와 같다). 관리자는 숨지 않은 활성 조사자 대신(26차 대신 처리와 같은 대상).
create function public.app_upload_city(p_actor text, p_name text, p_city bigint, p_day date)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb := public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
begin
  if p_name is null or p_city is null or p_day is null then
    raise exception 'bad_request';
  end if;
  if p_name <> p_actor and not (v_me ->> 'is_admin')::boolean then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.users as u where u.name = p_name and u.active and u.is_surveyor and not u.hidden) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities as c where c.id = p_city) then
    raise exception 'not_found';
  end if;
  insert into public.upload_city (name, day, city_id) values (p_name, p_day, p_city)
  on conflict (name, day) do update set city_id = excluded.city_id, at = now();
end;
$$;

-- complete용: 그 조사자가 그날 고른 도시의 network_md5(그날 고른 적 없음·도로망 없는 도시면 null).
create function public.upload_city_md5(p_name text, p_day date)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select lower(c.network_md5) from public.upload_city as u join public.cities as c on c.id = u.city_id where u.name = p_name and u.day = p_day;
$$;

revoke all on function public.app_upload_city(text, text, bigint, date) from public, anon, authenticated;
revoke all on function public.upload_city_md5(text, date) from public, anon, authenticated;
grant execute on function public.app_upload_city(text, text, bigint, date) to service_role;
grant execute on function public.upload_city_md5(text, date) to service_role;
