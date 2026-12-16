-- 12-09(사용자 「업로드 PAR가 매달 바껴서 통제정보 OCI 링크처럼 넣는 칸이 있어야」): [N1 업로드](관리자 업로더 → iWizard OCI 데이터 업로드)의
-- 업로드 PAR(OCI 쓰기 링크). 관리자가 [설정]에서 넣고, 웹에는 설정 여부·저장 시각만. 원문은 관리자 업로더만 받는다(iWizard 칸에 넣으려고).
create table public.n1_upload_par (
  id int primary key default 1 check (id = 1),
  url text not null,
  saved_at timestamptz not null default now(),
  saved_by text
);
alter table public.n1_upload_par enable row level security;
revoke all on public.n1_upload_par from public, anon, authenticated;

-- 모양: OCI PAR(https://{호스트}.oci.customer-oci.com/p/{토큰}/n/{네임스페이스}/b/{버킷}/o/) — 버킷은 정하지 않는다
create function public.n1_upload_par_ok(p_url text)
returns boolean language sql immutable set search_path = public as $$
  select p_url is not null and length(p_url) <= 1000
     and p_url ~ '^https://[A-Za-z0-9.-]+\.oci\.customer-oci\.com/p/[^/[:space:]<>|]+/n/[^/[:space:]<>|]+/b/[^/[:space:]<>|]+/o/?$';
$$;

create function public.app_n1_par_set(p_actor text, p_url text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  if not public.n1_upload_par_ok(p_url) then raise exception 'bad_request'; end if;
  insert into public.n1_upload_par (id, url, saved_at, saved_by) values (1, p_url, now(), p_actor)
  on conflict (id) do update set url = excluded.url, saved_at = now(), saved_by = p_actor;
  return jsonb_build_object('par_set', true, 'par_saved_at', now());
end;
$$;

-- 웹 [설정] 칸: 설정 여부·저장 시각만(URL은 안 준다)
create function public.app_n1_par_info(p_actor text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v public.n1_upload_par;
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  select * into v from public.n1_upload_par where id = 1;
  return jsonb_build_object('par_set', v.id is not null, 'par_saved_at', v.saved_at);
end;
$$;

-- 관리자 업로더 [N1 업로드]: 원문(없으면 null)
create function public.app_n1_par_get(p_actor text)
returns text language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  return (select url from public.n1_upload_par where id = 1);
end;
$$;

revoke all on function public.n1_upload_par_ok(text) from public, anon, authenticated;
revoke all on function public.app_n1_par_set(text, text) from public, anon, authenticated;
revoke all on function public.app_n1_par_info(text) from public, anon, authenticated;
revoke all on function public.app_n1_par_get(text) from public, anon, authenticated;
grant execute on function public.n1_upload_par_ok(text) to service_role;
grant execute on function public.app_n1_par_set(text, text) to service_role;
grant execute on function public.app_n1_par_info(text) to service_role;
grant execute on function public.app_n1_par_get(text) to service_role;
