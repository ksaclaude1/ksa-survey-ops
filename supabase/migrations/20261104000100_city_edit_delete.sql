-- Task 25(도시 이름 바꾸기·삭제, 사용자 2026-11-04). Drive 폴더(바운더리·링크) 이름 바꾸기·휴지통은 TS 액션
-- (actions/app.ts city_rename·city_delete)이 이 함수들 앞뒤로 한다 — SQL은 cities 행만.

-- 같은 이름이면 아무것도 안 하고 그대로 돌려준다(old_name = name) — Drive 이름 바꾸기가 실패한 뒤 [다시 시도]가
-- 같은 요청을 다시 보내도 안전하게. 다른 도시가 그 이름이면 conflict(unique 제약에 걸린 동시 요청도 같은 코드로).
-- 이름 규칙(validSegment·NFC)은 TS cityNameArg가 본다 — 여기선 길이만 다시(cities.name check와 같은 이중 방어).
create function public.app_city_rename(p_actor text, p_city bigint, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old text;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select name into v_old from public.cities where id = p_city for update;
  if not found then
    raise exception 'not_found';
  end if;
  if p_name is null or length(p_name) not between 1 and 30 then
    raise exception 'bad_request';
  end if;
  if v_old = p_name then
    return jsonb_build_object('id', p_city, 'name', p_name, 'old_name', v_old);
  end if;
  if exists (select 1 from public.cities where name = p_name) then
    raise exception 'conflict';
  end if;

  begin
    update public.cities set name = p_name where id = p_city;
  exception when unique_violation then
    raise exception 'conflict';
  end;

  return jsonb_build_object('id', p_city, 'name', p_name, 'old_name', v_old);
end;
$$;

revoke all on function public.app_city_rename(text, bigint, text) from public, anon, authenticated;
grant execute on function public.app_city_rename(text, bigint, text) to service_role;

-- city_rename 재시도(TS)가 화면이 보낸 old_name을 Drive 원본 이름으로 써도 되는지 본다 — 지금 그 이름의 도시가
-- 있으면(= 다른 도시의 폴더) 쓰면 안 된다. 없으면 id = null.
create function public.app_city_id_by_name(p_actor text, p_name text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  return jsonb_build_object('id', (select id from public.cities where name = p_name));
end;
$$;

revoke all on function public.app_city_id_by_name(text, text) from public, anon, authenticated;
grant execute on function public.app_city_id_by_name(text, text) to service_role;

-- cities 행을 지운다 — boundaries·daily_km·assign_runs는 FK on delete cascade로 같이 지워진다. submissions는
-- 도시별이 아니라(그날 조사자별) 그대로 남는다. 확인 이름(p_confirm, TS가 NFC로 맞춤) 대조는 행 잠금 아래에서 —
-- 확인과 삭제 사이에 이름이 바뀌는 경합이 없게. 다르면 bad_request.
create function public.app_city_delete(p_actor text, p_city bigint, p_confirm text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select name into v_name from public.cities where id = p_city for update;
  if not found then
    raise exception 'not_found';
  end if;
  if p_confirm is distinct from v_name then
    raise exception 'bad_request';
  end if;

  delete from public.cities where id = p_city;

  return jsonb_build_object('deleted', true, 'name', v_name);
end;
$$;

revoke all on function public.app_city_delete(text, bigint, text) from public, anon, authenticated;
grant execute on function public.app_city_delete(text, bigint, text) to service_role;
