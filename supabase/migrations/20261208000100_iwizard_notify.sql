-- 사용자 12-08 「iwizard 업로드 완료하면 … 업로더에 알림 … 전부 다 한테 말고 지정한 사람한테만」(관리 화면에서 고정 지정):
-- 받을 사람 = settings 'iwizard_notify'(이름 배열, 관리자 설정 화면). 업로더는 10분마다 공지와 함께 app_iwizard_done_latest를 묻고,
-- 지정된 사람에게만 최근 24시간 안에 끝난(done) 가장 최근 요청 한 건을 돌려준다(그 밖엔 null — 작은 응답).
create or replace function public.app_iwizard_notify_get(p_actor text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  return jsonb_build_object(
    'names', coalesce((select s.value from public.settings as s where s.key = 'iwizard_notify'), '[]'::jsonb),
    'users', coalesce((select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and not u.hidden), '[]'::jsonb));
end;
$$;

create or replace function public.app_iwizard_notify_set(p_actor text, p_names text[])
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v text[];
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  if p_names is null or cardinality(p_names) > 200 then raise exception 'bad_request'; end if;
  select coalesce(array_agg(distinct u.name order by u.name), '{}') into v
    from public.users as u where u.name = any(p_names) and u.active and not u.hidden;
  if cardinality(v) <> (select count(distinct x) from unnest(p_names) as x) then raise exception 'bad_request'; end if;
  insert into public.settings (key, value) values ('iwizard_notify', to_jsonb(v))
    on conflict (key) do update set value = excluded.value;
  return jsonb_build_object('names', to_jsonb(v));
end;
$$;

-- 업로더(활성 사용자 누구나 부름): 지정된 사람이면 최근 24시간 완료 한 건 {id, day, names(조사DB+영상조사DB 이름)}, 아니면 null.
create or replace function public.app_iwizard_done_latest(p_actor text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public.app_me(p_actor);
  if not coalesce((select s.value ? p_actor from public.settings as s where s.key = 'iwizard_notify'), false) then
    return null;
  end if;
  return (select jsonb_build_object('id', r.id, 'day', r.day,
                                    'names', to_jsonb(array(select distinct x from unnest(r.names || r.videos) as x order by x)))
            from public.iwizard_requests as r
           where r.status = 'done' and r.updated_at > now() - interval '24 hours'
           order by r.updated_at desc, r.id desc limit 1);
end;
$$;

revoke all on function public.app_iwizard_notify_get(text), public.app_iwizard_notify_set(text, text[]),
  public.app_iwizard_done_latest(text) from public, anon, authenticated;
grant execute on function public.app_iwizard_notify_get(text), public.app_iwizard_notify_set(text, text[]),
  public.app_iwizard_done_latest(text) to service_role;
