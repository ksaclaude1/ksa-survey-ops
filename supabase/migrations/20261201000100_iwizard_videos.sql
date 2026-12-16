-- 177차(사용자 12-01 「iwizard 업로드 요청할 때 영상조사DB 폴더에 있는 것도 같이 선택할 수 있게」): 요청에 영상조사DB(videos =
-- 그날 video_uploads 이름 = Drive 영상조사DB/{day}/{day}_{이름}(조사DB))도 담는다. 조사DB(names)와 합쳐 1~50개, 한쪽은 비어도 된다.
alter table public.iwizard_requests add column if not exists videos text[] not null default '{}';

drop index if exists public.iwizard_pending_request;
create unique index iwizard_pending_request on public.iwizard_requests(actor, day, names, videos) where status = 'pending';

drop function if exists public.app_iwizard_request(text, date, text[]);
create or replace function public.app_iwizard_request(p_actor text, p_day date, p_names text[], p_videos text[] default '{}')
returns bigint language plpgsql security definer set search_path = public as $$
declare
  selected text[];
  vids text[];
  request_id bigint;
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  p_names := coalesce(p_names, '{}');
  p_videos := coalesce(p_videos, '{}');
  if p_day is null or cardinality(p_names) + cardinality(p_videos) not between 1 and 50 then raise exception 'bad_request'; end if;
  select coalesce(array_agg(distinct s.name order by s.name), '{}') into selected
    from public.submissions s where s.day = p_day and s.state = '완료' and s.name = any(p_names)
    and not exists (select 1 from public.users u where u.name = s.name and u.hidden);
  select coalesce(array_agg(distinct v.name order by v.name), '{}') into vids
    from public.video_uploads v where v.day = p_day and v.name = any(p_videos);
  if cardinality(selected) <> cardinality(p_names) or cardinality(vids) <> cardinality(p_videos) then raise exception 'bad_request'; end if;
  insert into public.iwizard_requests(actor, day, names, videos) values(p_actor, p_day, selected, vids)
    on conflict(actor, day, names, videos) where status = 'pending' do update set actor = excluded.actor
    returning id into request_id;
  return request_id;
end;
$$;
revoke all on function public.app_iwizard_request(text, date, text[], text[]) from public, anon, authenticated;
grant execute on function public.app_iwizard_request(text, date, text[], text[]) to service_role;

-- 20261128000100 app_iwizard_claim + videos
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
  return jsonb_build_object('id', r.id, 'day', r.day, 'names', to_jsonb(r.names), 'videos', to_jsonb(r.videos), 'claim_token', r.claim_token);
end;
$$;

-- 20261129000100 app_iwizard_jobs + videos
create or replace function public.app_iwizard_jobs(p_actor text, p_day date)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'actor', actor, 'day', day, 'names', to_jsonb(names), 'videos', to_jsonb(videos),
      'status', status, 'stage', stage, 'error', error, 'worker_id', worker_id, 'created_at', created_at, 'updated_at', updated_at) order by id desc)
    from public.iwizard_requests where day = p_day), '[]'::jsonb);
end;
$$;
