-- 12-16(사용자 「중복 요청은 안되게 당연히 막혀 있지?」): 20261209000400 app_iwizard_request 그대로 + 겹치는 요청 막기.
-- 예전엔 '똑같은 대기 요청'만 하나로 합쳤고, 다른 관리자·다른 조합·진행 중인 날은 같은 사람이 또 올라갈 수 있었다.
create or replace function public.app_iwizard_request(p_actor text, p_day date, p_names text[], p_videos text[] default '{}',
                                                      p_more jsonb default '[]'::jsonb)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  selected text[];
  vids text[];
  request_id bigint;
  m jsonb;
  m_day date;
  m_names text[];
  m_videos text[];
  m_sel text[];
  m_vids text[];
  more_out jsonb := '[]'::jsonb;
  total int;
begin
  perform pg_advisory_xact_lock(hashtext('app_iwizard_request')); -- 12-16 겹침 확인과 넣기를 한 줄로(동시에 두 요청)
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  p_names := coalesce(p_names, '{}');
  p_videos := coalesce(p_videos, '{}');
  p_more := coalesce(p_more, '[]'::jsonb);
  if p_day is null or jsonb_typeof(p_more) <> 'array' or jsonb_array_length(p_more) > 6 then raise exception 'bad_request'; end if;
  total := cardinality(p_names) + cardinality(p_videos);
  select coalesce(array_agg(distinct s.name order by s.name), '{}') into selected
    from public.submissions s where s.day = p_day and s.state = '완료' and s.name = any(p_names)
    and not exists (select 1 from public.users u where u.name = s.name and u.hidden);
  select coalesce(array_agg(distinct v.name order by v.name), '{}') into vids
    from public.video_uploads v where v.day = p_day and v.name = any(p_videos);
  if cardinality(selected) <> cardinality(p_names) or cardinality(vids) <> cardinality(p_videos) then raise exception 'bad_request'; end if;
  for m in select x from jsonb_array_elements(p_more) as t(x) order by x->>'day' loop
    if jsonb_typeof(m) <> 'object' or jsonb_typeof(m->'names') is distinct from 'array' or jsonb_typeof(m->'videos') is distinct from 'array' then
      raise exception 'bad_request';
    end if;
    m_day := (m->>'day')::date;
    if m_day is null or m_day >= p_day or more_out @> jsonb_build_array(jsonb_build_object('day', m_day)) then raise exception 'bad_request'; end if;
    m_names := array(select jsonb_array_elements_text(m->'names'));
    m_videos := array(select jsonb_array_elements_text(m->'videos'));
    if cardinality(m_names) + cardinality(m_videos) < 1 then raise exception 'bad_request'; end if;
    select coalesce(array_agg(distinct s.name order by s.name), '{}') into m_sel
      from public.submissions s where s.day = m_day and s.state = '완료' and s.name = any(m_names)
      and not exists (select 1 from public.users u where u.name = s.name and u.hidden);
    select coalesce(array_agg(distinct v.name order by v.name), '{}') into m_vids
      from public.video_uploads v where v.day = m_day and v.name = any(m_videos);
    if cardinality(m_sel) <> cardinality(m_names) or cardinality(m_vids) <> cardinality(m_videos) then raise exception 'bad_request'; end if;
    more_out := more_out || jsonb_build_array(jsonb_build_object('day', m_day, 'names', to_jsonb(m_sel), 'videos', to_jsonb(m_vids)));
    total := total + cardinality(m_sel) + cardinality(m_vids);
  end loop;
  if total not between 1 and 50 or cardinality(selected) + cardinality(vids) + jsonb_array_length(more_out) = 0 then
    raise exception 'bad_request';
  end if;
  -- 12-16(사용자 「중복 요청은 안되게 당연히 막혀 있지?」): 같은 요청 그대로(대기 중)는 그 번호(두 번 누름), 대기·진행 중 요청과
  -- 같은 날·같은 사람(조사DB·영상 구분 없이, 여러 날 more 포함)이 겹치면 conflict(409) — 같은 데이터가 iWizard에 두 번 올라가지 않게.
  select id into request_id from public.iwizard_requests
   where status = 'pending' and actor = p_actor and day = p_day and names = selected and videos = vids and more = more_out;
  if found then return request_id; end if;
  if exists (
    with mine(d, n) as (
      select p_day, x from unnest(selected || vids) x
      union select (e->>'day')::date, jsonb_array_elements_text(coalesce(e->'names', '[]') || coalesce(e->'videos', '[]')) from jsonb_array_elements(more_out) e),
    busy(d, n) as (
      select r.day, x from public.iwizard_requests r, unnest(r.names || r.videos) x where r.status in ('pending', 'claimed')
      union select (e->>'day')::date, jsonb_array_elements_text(coalesce(e->'names', '[]') || coalesce(e->'videos', '[]'))
        from public.iwizard_requests r, jsonb_array_elements(r.more) e where r.status in ('pending', 'claimed'))
    select 1 from mine join busy using (d, n)) then
    raise exception 'conflict';
  end if;
  insert into public.iwizard_requests(actor, day, names, videos, more) values(p_actor, p_day, selected, vids, more_out)
    on conflict(actor, day, names, videos, more) where status = 'pending' do update set actor = excluded.actor
    returning id into request_id;
  return request_id;
end;
$$;
revoke all on function public.app_iwizard_request(text, date, text[], text[], jsonb) from public, anon, authenticated;
grant execute on function public.app_iwizard_request(text, date, text[], text[], jsonb) to service_role;
