-- 12-15(사용자 「관리자 계정 전부 버튼이 생겨?」 → 웹 [설정]에서 체크한 사람만): 업로더 [현황] 탭(현황·iWizard 요청·ETC 병합 요청·실시간 로그)을
-- 볼 사람 = settings 'uploader_status_tab'(이름 배열 — 관리자만 고를 수 있다). [iWizard 완료 알림](20261208000100)과 같은 방식.
-- 처음엔 배준호만(사용자 「배준호 계정으로 로그인 했을 때만」).
insert into public.settings (key, value)
select 'uploader_status_tab', '["배준호"]'::jsonb where exists (select 1 from public.users where name = '배준호')
on conflict (key) do nothing;

create or replace function public.app_status_tab_get(p_actor text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return jsonb_build_object(
    'names', coalesce((select s.value from public.settings as s where s.key = 'uploader_status_tab'), '[]'::jsonb),
    'users', coalesce((select jsonb_agg(u.name order by u.name collate "C") from public.users as u
                        where u.active and not u.hidden and public.is_admin(u.name)), '[]'::jsonb));
end;
$$;

create or replace function public.app_status_tab_set(p_actor text, p_names text[])
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v text[];
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_names is null or cardinality(p_names) > 200 then raise exception 'bad_request'; end if;
  select coalesce(array_agg(distinct u.name order by u.name), '{}') into v
    from public.users as u where u.name = any(p_names) and u.active and not u.hidden and public.is_admin(u.name);
  if cardinality(v) <> (select count(distinct x) from unnest(p_names) as x) then raise exception 'bad_request'; end if;
  insert into public.settings (key, value) values ('uploader_status_tab', to_jsonb(v))
    on conflict (key) do update set value = excluded.value;
  return jsonb_build_object('names', to_jsonb(v));
end;
$$;

-- 업로더(누구나 부름): 이 사람에게 [현황] 탭을 보일지. 관리자이고 체크돼 있어야 참(관리자에서 빠지면 체크돼 있어도 거짓).
create or replace function public.app_status_tab_mine(p_actor text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public.app_me(p_actor);
  return jsonb_build_object('shown', public.is_admin(p_actor) is true
    and coalesce((select s.value ? p_actor from public.settings as s where s.key = 'uploader_status_tab'), false));
end;
$$;

revoke all on function public.app_status_tab_get(text), public.app_status_tab_set(text, text[]),
  public.app_status_tab_mine(text) from public, anon, authenticated;
grant execute on function public.app_status_tab_get(text), public.app_status_tab_set(text, text[]),
  public.app_status_tab_mine(text) to service_role;
