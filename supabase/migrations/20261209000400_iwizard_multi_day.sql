-- 12-09(사용자 「하나만 선택하면 그 날을 차수로, 여러 날을 선택하면 제일 최근날에 선택한 차수의 DB를 한 폴더로 업로드 ·
-- etc도 제일 최근 날 거만」): 요청 하나에 앞선 날들(more = [{day, names, videos}], 날 오름차순)을 더 담는다. day = 가장 최근 날 = 차수.
-- 실행기(v11~)가 앞선 날 폴더를 그 사람의 최근 날 폴더로 합친다(Link·Log·GPSLog 등은 이름이 겹치면 _1, DB\etc.db는 가장 최근 날 것만).
alter table public.iwizard_requests add column if not exists more jsonb not null default '[]'::jsonb;

drop index if exists public.iwizard_pending_request;
create unique index iwizard_pending_request on public.iwizard_requests(actor, day, names, videos, more) where status = 'pending';

drop function if exists public.app_iwizard_request(text, date, text[], text[]);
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
  insert into public.iwizard_requests(actor, day, names, videos, more) values(p_actor, p_day, selected, vids, more_out)
    on conflict(actor, day, names, videos, more) where status = 'pending' do update set actor = excluded.actor
    returning id into request_id;
  return request_id;
end;
$$;
revoke all on function public.app_iwizard_request(text, date, text[], text[], jsonb) from public, anon, authenticated;
grant execute on function public.app_iwizard_request(text, date, text[], text[], jsonb) to service_role;

-- 20261201000100 app_iwizard_claim + more
create or replace function public.app_iwizard_claim(p_actor text, p_worker text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r public.iwizard_requests;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_worker is null or length(p_worker) not between 1 and 100 then raise exception 'bad_request'; end if;
  update public.iwizard_requests
     set status = case when stage is null or stage = 'downloading' then 'pending' else 'needs_review' end,
         error = case when stage is null or stage = 'downloading' then error else '실행기 연락이 끊겼습니다 — iWizard 업로드 결과를 확인하세요' end,
         claim_token = case when stage is null or stage = 'downloading' then null else claim_token end,
         updated_at = now()
   where status = 'claimed' and coalesce(updated_at, claimed_at) < now() - interval '30 minutes';
  select * into r from public.iwizard_requests where status = 'pending' order by id for update skip locked limit 1;
  if not found then return null; end if;
  update public.iwizard_requests
     set status = 'claimed', stage = 'downloading', claim_token = gen_random_uuid(), worker_id = p_worker,
         claimed_at = now(), updated_at = now(), error = null
   where id = r.id returning * into r;
  return jsonb_build_object('id', r.id, 'day', r.day, 'names', to_jsonb(r.names), 'videos', to_jsonb(r.videos), 'more', r.more,
                            'claim_token', r.claim_token);
end;
$$;

-- 20261201000100 app_iwizard_jobs + more
create or replace function public.app_iwizard_jobs(p_actor text, p_day date)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'actor', actor, 'day', day, 'names', to_jsonb(names), 'videos', to_jsonb(videos),
      'more', more, 'status', status, 'stage', stage, 'error', error, 'worker_id', worker_id, 'created_at', created_at, 'updated_at', updated_at)
      order by id desc)
    from public.iwizard_requests where day = p_day), '[]'::jsonb);
end;
$$;
