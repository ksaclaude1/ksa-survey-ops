-- 12-16(사용자 「완료되면 최종로그 텔레그램으로 정리해서 보내줘 · 올리는 과정도 큰 틀에서 텔레그램으로 · ai 안 써도 되지?」
--        「자주 쓰는 명령어는 저장 해놓을 수 없어?」):
-- 1) 알림 — iWizard·N1 요청의 단계·결과가 바뀌면 트리거가 bot_outbox에 글을 쌓는다(AI 없음, 글은 여기서 정한다).
--    받는 곳 = notify_chat(텔레그램에서 요청한 방) 없으면 요청한 사람의 텔레그램(1:1, bot_users에 켜져 있을 때). 둘 다 없으면 안 보냄.
--    보내기는 upload-session이 실행기·업로더 연락(갱신·선점·살아 있음) 끝에 bot_outbox_take로 꺼내서.
-- 2) 저장 명령어 — 사람마다 /저장 이름 내용 → /이름.
alter table public.iwizard_requests add column if not exists notify_chat bigint;
alter table public.n1_requests add column if not exists notify_chat bigint;

create table if not exists public.bot_outbox (
  id bigserial primary key,
  chat bigint not null,
  text text not null,
  created_at timestamptz not null default now()
);
alter table public.bot_outbox enable row level security;
revoke all on public.bot_outbox from public, anon, authenticated;

create or replace function public.bot_chat_for(p_actor text, p_notify bigint)
returns bigint language sql stable security definer set search_path = public as $$
  select coalesce(p_notify, (select b.tg_id::bigint from public.bot_users b join public.users u on u.name = b.name
                              where b.name = p_actor and b.enabled and u.active));
$$;

create or replace function public.bot_tail(p_log text, p_n int)
returns text language sql immutable as $$
  select array_to_string(l[greatest(1, cardinality(l) - p_n + 1):cardinality(l)], E'\n')
    from (select string_to_array(rtrim(coalesce(p_log, ''), E'\n'), E'\n') as l) x;
$$;

create or replace function public.bot_minutes(p_from timestamptz, p_to timestamptz)
returns text language sql immutable as $$
  select case when p_from is null or p_to is null then '' else ' · ' || greatest(0, round(extract(epoch from p_to - p_from) / 60))::int || '분' end;
$$;

create or replace function public.iwizard_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  chat bigint := public.bot_chat_for(new.actor, new.notify_chat);
  who text := array_to_string(new.names || array(select v || '(영상)' from unnest(new.videos) v), ', ');
  head text := format('iWizard 요청 %s번 · %s · %s', new.id, new.day, who);
  msg text;
begin
  if chat is null then return new; end if;
  if new.status is distinct from old.status and new.status in ('done', 'failed', 'needs_review', 'cancelled') then
    msg := case new.status when 'done' then '✅ 끝났습니다' when 'failed' then '❌ 실패했습니다'
                           when 'needs_review' then '⚠ 확인이 필요합니다(업로드 결과를 확인하세요)' else '취소됐습니다' end
        || E'\n' || head || public.bot_minutes(new.claimed_at, new.updated_at)
        || coalesce(E'\n오류: ' || new.error, '')
        || case when coalesce(new.live_log, '') <> '' then E'\n\n최종 로그(끝 15줄):\n' || public.bot_tail(new.live_log, 15) else '' end;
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
drop trigger if exists iwizard_notify on public.iwizard_requests;
create trigger iwizard_notify after update on public.iwizard_requests for each row execute function public.iwizard_notify();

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
    msg := case new.status when 'done' then '✅ N1 업로드 끝났습니다' when 'failed' then '❌ N1 업로드 실패' else 'N1 요청 취소됐습니다' end
        || E'\n' || head || coalesce(' → ' || new.upload_name, '') || public.bot_minutes(new.started_at, coalesce(new.finished_at, new.updated_at))
        || case when new.partial then E'\n⚠ 중간에 끊겨 일부만 올라갔을 수 있습니다' else '' end
        || coalesce(E'\n오류: ' || new.error, '')
        || case when coalesce(new.log, '') <> '' then E'\n\n최종 로그(끝 15줄):\n' || public.bot_tail(new.log, 15) else '' end;
  end if;
  if msg is not null then insert into public.bot_outbox(chat, text) values (chat, left(msg, 8000)); end if;
  return new;
end;
$$;
drop trigger if exists n1_notify on public.n1_requests;
create trigger n1_notify after update on public.n1_requests for each row execute function public.n1_notify();

-- 보낼 글 꺼내기(꺼내면 지운다 — 보내다 실패하면 그 알림은 빠진다; 오래된 것부터 20개)
create or replace function public.bot_outbox_take()
returns jsonb language sql security definer set search_path = public as $$
  with d as (delete from public.bot_outbox where id in (select id from public.bot_outbox order by id limit 20 for update skip locked) returning *)
  select coalesce(jsonb_agg(jsonb_build_object('chat', chat, 'text', text) order by id), '[]'::jsonb) from d;
$$;

-- 텔레그램에서 요청한 것은 그 방으로 알림
create or replace function public.bot_set_notify(p_kind text, p_id bigint, p_chat bigint)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_kind = 'iwizard' then update public.iwizard_requests set notify_chat = p_chat where id = p_id;
  elsif p_kind = 'n1' then update public.n1_requests set notify_chat = p_chat where id = p_id;
  else raise exception 'bad_request'; end if;
end;
$$;

create table if not exists public.bot_shortcuts (
  owner text not null references public.users(name) on update cascade on delete cascade,
  name text not null check (name ~ '^[^\s/@]{1,20}$'),
  body text not null check (length(body) between 1 and 500),
  primary key (owner, name)
);
alter table public.bot_shortcuts enable row level security;
revoke all on public.bot_shortcuts from public, anon, authenticated;

-- 저장(같은 이름이면 바꿈, 사람마다 30개) → 저장한 이름 | null(넘침)
create or replace function public.bot_shortcut_save(p_owner text, p_name text, p_body text)
returns text language plpgsql security definer set search_path = public as $$
begin
  if (select count(*) from public.bot_shortcuts where owner = p_owner and name <> lower(p_name)) >= 30 then return null; end if;
  insert into public.bot_shortcuts(owner, name, body) values (p_owner, lower(p_name), p_body)
  on conflict (owner, name) do update set body = excluded.body;
  return lower(p_name);
end;
$$;

create or replace function public.bot_shortcut_list(p_owner text)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'body', body) order by name), '[]'::jsonb) from public.bot_shortcuts where owner = p_owner;
$$;

create or replace function public.bot_shortcut_get(p_owner text, p_name text)
returns text language sql stable security definer set search_path = public as $$
  select body from public.bot_shortcuts where owner = p_owner and name = lower(p_name);
$$;

create or replace function public.bot_shortcut_delete(p_owner text, p_name text)
returns boolean language sql security definer set search_path = public as $$
  with d as (delete from public.bot_shortcuts where owner = p_owner and name = lower(p_name) returning 1) select exists(select 1 from d);
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_chat_for(text,bigint)', 'bot_outbox_take()', 'bot_set_notify(text,bigint,bigint)',
                           'bot_shortcut_save(text,text,text)', 'bot_shortcut_list(text)', 'bot_shortcut_get(text,text)',
                           'bot_shortcut_delete(text,text)', 'iwizard_notify()', 'n1_notify()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
