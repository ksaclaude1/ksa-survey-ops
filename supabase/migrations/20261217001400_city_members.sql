-- 12-17 사용자 「전체 사용자 등록은 두고 도시별로 투입 조사자를 지정할 수 있게 … 현장 조사, 영상 조사로 나눠서」
-- [도시 설정] 「조사자 현황」에서 추가·삭제·수정. 현장(field) = 조사DB를 올리는 조사자(활성 조사자 계정만),
-- 영상(video) = 영상조사DB를 올리는 사람(계정 없는 이름도 됨 — 영상조사DB는 폴더 이름으로 올라온다).
-- 대시보드(upload-session withMembers): 그 도시에 명단이 있으면 조사자 목록 = 현장 명단만, 영상 완료 = 명단 이름만. 비어 있으면 예전처럼 전원.
create table if not exists public.city_members (
  id bigint generated always as identity primary key,
  city_id bigint not null references public.cities (id) on delete cascade,
  name text not null check (length(name) between 1 and 30 and name = trim(name)),
  kind text not null check (kind in ('field', 'video')),
  unique (city_id, name)
);
alter table public.city_members enable row level security;
revoke all on public.city_members from public, anon, authenticated;

-- 대시보드가 붙이는 명단(서비스 키만) — [{id, name, kind}] 이름순
create or replace function public.city_members_of(p_city_id bigint)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'kind', m.kind) order by m.kind, m.name collate "C"), '[]'::jsonb)
  from public.city_members as m where m.city_id = p_city_id;
$$;

-- 추가(p_id null)·수정(p_id). 관리자만. 같은 도시에 같은 이름이 있으면 conflict. 돌려주는 값 = 그 도시 명단 전체.
create or replace function public.app_city_member_save(p_actor text, p_city bigint, p_id bigint, p_name text, p_kind text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_name text := trim(coalesce(p_name, ''));
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  if v_name = '' or length(v_name) > 30 or p_kind is null or p_kind not in ('field', 'video') then raise exception 'bad_request'; end if;
  if not exists (select 1 from public.cities where id = p_city) then raise exception 'not_found'; end if;
  if p_kind = 'field' and not exists (select 1 from public.users as u where u.name = v_name and u.active and u.is_surveyor) then
    raise exception 'bad_request'; -- 현장은 조사자 계정만
  end if;
  if exists (select 1 from public.city_members where city_id = p_city and name = v_name and id is distinct from p_id) then
    raise exception 'conflict';
  end if;
  if p_id is null then
    insert into public.city_members (city_id, name, kind) values (p_city, v_name, p_kind);
  else
    update public.city_members set name = v_name, kind = p_kind where id = p_id and city_id = p_city;
    if not found then raise exception 'not_found'; end if;
  end if;
  return public.city_members_of(p_city);
end;
$$;

create or replace function public.app_city_member_delete(p_actor text, p_city bigint, p_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  delete from public.city_members where id = p_id and city_id = p_city;
  return public.city_members_of(p_city);
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['city_members_of(bigint)', 'app_city_member_save(text,bigint,bigint,text,text)', 'app_city_member_delete(text,bigint,bigint)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

select public.ai_reader_grant_all(); -- 20261217000800 규칙: 새 표도 비서가 읽게
