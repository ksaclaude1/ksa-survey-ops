-- 12-16(사용자 「업로드 완료 후 iwizard 로그창에 뜨는 전체 로그는 안오네? 텔레그램으로도 로그 다 보내고 완료라고 보내줘」):
-- 1) iwizard_requests.full_log = 끝날 때(done·needs_review·failed) 실행기 v19가 보내는 iWizard 로그 창 전체(이번 작업, 최대 50만 자).
--    live_log(작업 중 5초마다, 끝 150줄)는 그대로. 업로더 [iWizard 실시간 로그]는 끝난 뒤엔 전체를 보인다.
-- 2) 텔레그램 알림: 끝나면 로그를 .txt 파일로 먼저, 그다음 결과 글("✅ 끝났습니다" …). N1도 같게(로그 파일 → 결과).
alter table public.iwizard_requests add column if not exists full_log text;
alter table public.bot_outbox add column if not exists file_name text;
alter table public.bot_outbox add column if not exists file_text text;

drop function if exists public.app_iwizard_update(text, bigint, uuid, text, text, text, text);
create function public.app_iwizard_update(p_actor text, p_id bigint, p_token uuid, p_stage text, p_error text,
                                          p_detail text default null, p_log text default null, p_full text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
  w text;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_stage not in ('downloading', 'uploading', 'extracting', 'publishing', 'done', 'needs_review', 'failed') then raise exception 'bad_request'; end if;
  update public.iwizard_requests
     set stage = p_stage,
         status = case p_stage when 'done' then 'done' when 'needs_review' then 'needs_review' when 'failed' then 'failed' else 'claimed' end,
         error = case when p_stage in ('needs_review', 'failed') then left(p_error, 2000) else null end,
         detail = case when p_stage in ('needs_review', 'failed') then left(p_detail, 20000) else detail end,
         live_log = coalesce(left(p_log, 20000), live_log),
         full_log = case when p_stage in ('done', 'needs_review', 'failed') and p_full is not null then left(p_full, 500000) else full_log end,
         updated_at = now()
   where id = p_id and claim_token = p_token and status = 'claimed'
   returning worker_id into w;
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if;
  update public.iwizard_agents set seen_at = now() where worker_id = w;
  return '{}'::jsonb;
end;
$$;
revoke all on function public.app_iwizard_update(text, bigint, uuid, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.app_iwizard_update(text, bigint, uuid, text, text, text, text, text) to service_role;

-- 20261215000100 그대로 + 끝난 작업은 전체 로그
create or replace function public.app_iwizard_live(p_actor text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return jsonb_build_object(
    'now', now(),
    'agent', (select jsonb_build_object('worker_id', worker_id, 'seen_at', seen_at, 'state', state, 'version', version)
                from public.iwizard_agents order by seen_at desc limit 1),
    'job', (select jsonb_build_object('id', id, 'day', day, 'names', to_jsonb(names), 'videos', to_jsonb(videos), 'status', status,
                                      'stage', stage, 'error', error, 'created_at', created_at, 'updated_at', updated_at,
                                      'log', case when coalesce(full_log, '') <> '' then '[iWizard 로그 — 전체]' || E'\n' || full_log else live_log end,
                                      'detail', detail)
              from public.iwizard_requests order by id desc limit 1));
end;
$$;
revoke all on function public.app_iwizard_live(text) from public, anon, authenticated;
grant execute on function public.app_iwizard_live(text) to service_role;

-- 20261216000600 그대로 + 끝나면 로그 파일 먼저(있으면), 결과 글에는 로그 끝부분 대신 "전체 로그는 위 파일"
create or replace function public.iwizard_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  chat bigint := public.bot_chat_for(new.actor, new.notify_chat);
  who text := array_to_string(new.names || array(select v || '(영상)' from unnest(new.videos) v), ', ');
  head text := format('iWizard 요청 %s번 · %s · %s', new.id, new.day, who);
  logtext text := coalesce(nullif(new.full_log, ''), nullif(new.live_log, ''));
  msg text;
begin
  if chat is null then return new; end if;
  if new.status is distinct from old.status and new.status in ('done', 'failed', 'needs_review', 'cancelled') then
    if logtext is not null and new.status <> 'cancelled' then
      insert into public.bot_outbox(chat, text, file_name, file_text)
      values (chat, left(head || ' — 전체 로그', 1000), format('iwizard_%s_%s_log.txt', new.id, to_char(new.day, 'YYYYMMDD')), logtext);
    end if;
    msg := case new.status when 'done' then '✅ 완료 — iWizard 업로드가 끝났습니다' when 'failed' then '❌ 실패했습니다'
                           when 'needs_review' then '⚠ 확인이 필요합니다(업로드 결과를 확인하세요)' else '취소됐습니다' end
        || E'\n' || head || public.bot_minutes(new.claimed_at, new.updated_at)
        || coalesce(E'\n오류: ' || new.error, '')
        || case when logtext is not null and new.status <> 'cancelled' then E'\n전체 로그는 위 파일에 있습니다.' else '' end;
  elsif new.status is distinct from old.status and new.status = 'pending' and old.status = 'claimed' then
    msg := '⏸ 실행기 연락이 끊겨 다시 대기합니다' || E'\n' || head;
  elsif new.status = 'claimed' and new.stage is distinct from old.stage then
    msg := case new.stage when 'downloading' then '📥 1/4 데이터 받는 중' when 'uploading' then '⬆ 2/4 iWizard 업로드 중'
                          when 'extracting' then '🗺 3/4 SHP 추출 중' when 'publishing' then '☁ 4/4 SHP를 Drive에 올리는 중' end
        || E'\n' || head;
  end if;
  if msg is not null then insert into public.bot_outbox(chat, text) values (chat, left(msg, 8000)); end if;
  return new;
end;
$$;

create or replace function public.n1_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  chat bigint := public.bot_chat_for(new.requested_by, new.notify_chat);
  head text := format('N1 %s번 · %s%s', new.id, new.day, case when new.source = 'manual' then ' · 손 업로드' else '' end);
  msg text;
begin
  if chat is null or new.status is not distinct from old.status then return new; end if;
  if new.status = 'running' then
    msg := '⬆ N1 업로드 시작' || E'\n' || head;
  elsif new.status in ('done', 'failed', 'cancelled') then
    if coalesce(new.log, '') <> '' and new.status <> 'cancelled' then
      insert into public.bot_outbox(chat, text, file_name, file_text)
      values (chat, left(head || ' — 전체 로그', 1000), format('n1_%s_%s_log.txt', new.id, to_char(new.day, 'YYYYMMDD')), new.log);
    end if;
    msg := case new.status when 'done' then '✅ 완료 — N1 업로드가 끝났습니다' when 'failed' then '❌ N1 업로드 실패' else 'N1 요청 취소됐습니다' end
        || E'\n' || head || coalesce(' → ' || new.upload_name, '') || public.bot_minutes(new.started_at, coalesce(new.finished_at, new.updated_at))
        || case when new.partial then E'\n⚠ 중간에 끊겨 일부만 올라갔을 수 있습니다' else '' end
        || coalesce(E'\n오류: ' || new.error, '')
        || case when coalesce(new.log, '') <> '' and new.status <> 'cancelled' then E'\n전체 로그는 위 파일에 있습니다.' else '' end;
  end if;
  if msg is not null then insert into public.bot_outbox(chat, text) values (chat, left(msg, 8000)); end if;
  return new;
end;
$$;

-- 파일 칸도 꺼낸다(오래된 것부터 20개 — 파일 다음에 결과 글 순서 그대로)
create or replace function public.bot_outbox_take()
returns jsonb language sql security definer set search_path = public as $$
  with d as (delete from public.bot_outbox where id in (select id from public.bot_outbox order by id limit 20 for update skip locked) returning *)
  select coalesce(jsonb_agg(jsonb_build_object('chat', chat, 'text', text, 'file_name', file_name, 'file_text', file_text) order by id), '[]'::jsonb) from d;
$$;
revoke all on function public.bot_outbox_take() from public, anon, authenticated;
grant execute on function public.bot_outbox_take() to service_role;
