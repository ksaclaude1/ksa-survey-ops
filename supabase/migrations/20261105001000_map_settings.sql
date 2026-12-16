-- 6차 B: 지도 색·굵기(map_style, 모두에게 적용) + 구글 지도 브라우저 키(maps_api_key, 비밀 아님 — HTTP 리퍼러로
-- https://ksa-survey.pages.dev/* 만 쓰게 묶는다, docs/google-maps-key.md). 둘 다 관리자가 settings_set으로 쓰고,
-- 로그인한 사용자 누구나 map_settings(app_map_settings)로 읽는다. app_dashboard는 건드리지 않는다(다른 작업이 재정의).
insert into public.settings (key, value) values ('map_style', 'null'), ('maps_api_key', '""')
on conflict (key) do nothing;

-- 20261103000400_admin.sql 본문 + 키 두 개. 모양 검사: TS(app.ts mapStyleArg)가 엄격하게(키·#rrggbb·범위) 보고, 여기선
-- RPC를 직접 불러도 엉뚱한 값이 안 들어가게 겉모양만(객체 + 크기 상한 / 키 글자) 다시 본다.
create or replace function public.app_settings_set(p_actor text, p_key text, p_value jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_key = 'deadline' then
    if jsonb_typeof(p_value) is distinct from 'string'
       or (p_value #>> '{}') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
      raise exception 'bad_request';
    end if;
  elsif p_key = 'map_style' then
    if jsonb_typeof(p_value) is distinct from 'object' or length(p_value::text) > 4000 then
      raise exception 'bad_request';
    end if;
  elsif p_key = 'maps_api_key' then
    if jsonb_typeof(p_value) is distinct from 'string' or (p_value #>> '{}') !~ '^[A-Za-z0-9_-]{0,100}$' then
      raise exception 'bad_request';
    end if;
  else
    raise exception 'bad_request';
  end if;

  insert into public.settings (key, value) values (p_key, p_value)
  on conflict (key) do update set value = excluded.value;
  return jsonb_build_object('key', p_key, 'value', p_value);
end;
$$;

-- 활성 사용자면 누구나(app_me가 아니면 not_found). map_style null = 아직 안 정함(화면이 기본값으로).
create function public.app_map_settings(p_actor text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor);
  return jsonb_build_object(
    'map_style', coalesce((select s.value from public.settings as s where s.key = 'map_style'), 'null'::jsonb),
    'maps_api_key', coalesce((select s.value #>> '{}' from public.settings as s where s.key = 'maps_api_key'), ''));
end;
$$;

revoke all on function public.app_map_settings(text) from public, anon, authenticated;
grant execute on function public.app_map_settings(text) to service_role;
