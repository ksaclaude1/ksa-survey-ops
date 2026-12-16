-- 104차(사용자 2026-11-16 「업로드 된 것들 폴더 이름을 바꿔야 될 상황이 생길 수도 있는데 … 페이지에서 바꿀 수 있는 방법도 있으면 기능 추가 해줘. 관리자나 admin만」):
-- 그날 한 조사자의 업로드를 다른 조사자 이름으로 — Drive 세 곳(조사DB·계산용 rst·ETC 파일)은 Edge(upload_rename)가 먼저 바꾸고,
-- 여기서는 그날 제출(submissions)·업로드 도시(upload_city)와 그날 업로드로 센 링크(counted_links, reason rst·gps — 사람 완료 몫 'done'은
-- 그대로)를 옮긴다. 일일 실적(daily_done·daily_km)은 Edge가 그날 다시 계산을 요청해 새 이름으로 다시 쓴다. 센 링크를 여기서 옮기는 까닭
-- (Codex 104 high): 그 뒤 날짜에 완료된 바운더리는 그날 링크가 얼어 있어 다시 계산이 옛 이름 그대로 두고 옛 이름 실적으로 다시 센다.
-- 새 이름은 숨김 아닌 조사자. 새 이름이 그날 이미 제출했거나 다른 도시를 골라 두었으면 섞이지 않게 conflict(아무것도 안 바꿈).
-- 7일(계산용 rst 보관)이 지난 날은 다시 계산할 수 없어 실적이 옛 이름에 남으므로 받지 않는다(bad_request).
-- Codex 104 2차: 같은 날·같은 이름을 두 요청이 동시에 바꾸면 늦은 쪽의 되돌리기가 앞 쪽 Drive를 옛 이름으로 돌린다 → Drive를 건드리기 전에
-- 잠금(upload_rename_locks, 그날 옛·새 이름 둘 다)을 잡는다(app_upload_rename_begin). 끝(app_upload_rename)·실패(app_upload_rename_end)에서 풀고,
-- 결과를 모를 때(응답 끊김)는 Edge가 풀지 않는다 — 5분 지나면 다음 begin이 치운다.

create table public.upload_rename_locks (
  day date not null,
  name text not null,
  at timestamptz not null default now(),
  primary key (day, name)
);
alter table public.upload_rename_locks enable row level security;
revoke all on public.upload_rename_locks from public, anon, authenticated;

create function public.app_upload_rename_check(p_actor text, p_day date, p_old text, p_new text)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_day is null or p_day > (now() at time zone 'Asia/Riyadh')::date or p_day < (now() at time zone 'Asia/Riyadh')::date - 6
     or p_old is null or p_new is null or p_old = p_new then
    raise exception 'bad_request';
  end if;
  if not exists (select 1 from public.users where name = p_new and is_surveyor and not hidden) then
    raise exception 'not_found';
  end if;
  if exists (select 1 from public.submissions where day = p_day and name = p_new)
     or exists (select 1 from public.upload_city as n where n.day = p_day and n.name = p_new
                   and n.city_id is distinct from (select o.city_id from public.upload_city as o where o.day = p_day and o.name = p_old)) then
    raise exception 'conflict';
  end if;
end;
$$;

create function public.app_upload_rename_begin(p_actor text, p_day date, p_old text, p_new text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.app_upload_rename_check(p_actor, p_day, p_old, p_new);
  delete from public.upload_rename_locks where at < now() - interval '5 minutes';
  insert into public.upload_rename_locks (day, name) values (p_day, p_old), (p_day, p_new);
exception when unique_violation then
  raise exception 'conflict'; -- 같은 날 그 이름을 바꾸는 중
end;
$$;

create function public.app_upload_rename_end(p_actor text, p_day date, p_old text, p_new text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  delete from public.upload_rename_locks where day = p_day and name in (p_old, p_new);
end;
$$;

create function public.app_upload_rename(p_actor text, p_day date, p_old text, p_new text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_s int;
  v_c int;
begin
  perform public.app_upload_rename_check(p_actor, p_day, p_old, p_new);
  update public.submissions set name = p_new, at = now() where day = p_day and name = p_old;
  get diagnostics v_s = row_count;
  -- 새 이름에 같은 도시가 이미 있으면(올리던 중) 그것을 남기고 옛 이름 것만 지운다 — 다른 도시면 위 검사가 막았다
  update public.upload_city set name = p_new where day = p_day and name = p_old
     and not exists (select 1 from public.upload_city where day = p_day and name = p_new);
  delete from public.upload_city where day = p_day and name = p_old;
  update public.counted_links set name = p_new where first_day = p_day and name = p_old and reason <> 'done';
  get diagnostics v_c = row_count;
  delete from public.upload_rename_locks where day = p_day and name in (p_old, p_new);
  return jsonb_build_object('submissions', v_s, 'counted_links', v_c);
end;
$$;

revoke all on function public.app_upload_rename_check(text, date, text, text) from public, anon, authenticated;
revoke all on function public.app_upload_rename(text, date, text, text) from public, anon, authenticated;
revoke all on function public.app_upload_rename_begin(text, date, text, text) from public, anon, authenticated;
revoke all on function public.app_upload_rename_end(text, date, text, text) from public, anon, authenticated;
grant execute on function public.app_upload_rename_begin(text, date, text, text) to service_role;
grant execute on function public.app_upload_rename_end(text, date, text, text) to service_role;
grant execute on function public.app_upload_rename_check(text, date, text, text) to service_role;
grant execute on function public.app_upload_rename(text, date, text, text) to service_role;
