-- 12-17 사용자:
-- 1) 「⚠️ 확인이 필요합니다 … 이런 알림 한 번만 보내주고 확인 누르면 2번 이상 같은 알림 보내지마」:
--    같은 문제(출처·어디·글·자세히 — '누구'(러너 번호 등)는 빼고)는 처음 한 번만 텔레그램으로. 그 뒤로는 확인을 했든 안 했든
--    기록의 횟수·마지막 시각만 올린다(웹 [설정] 「문제 기록」에서 보임). 알림에 [확인] 버튼 → 누르면 풀었음 표시 + 버튼 사라짐.
--    (예전: 30분 지나면 같은 알림이 또 감 — 매일 계산마다 '제다 시트 빈 열 없음'이 반복)
-- (3번 받는 폴더는 아래)
-- 2) 「조사db업로더 완료 로그는 왜 안 보내줘? shp 추출 완료만 보내주고」: iWizard 업로드가 끝나 SHP 추출로 넘어갈 때
--    "✅ 조사DB 업로드 완료"를 분명히(실행기 v21은 끝 로그 파일에 업로드 로그도 붙인다).
alter table public.bot_outbox add column if not exists keyboard jsonb;

create or replace function public.app_error_report(p_source text, p_who text, p_place text, p_message text, p_detail text)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  v_src text := left(coalesce(nullif(trim(p_source), ''), '?'), 40);
  v_who text := left(coalesce(p_who, ''), 80);
  v_plc text := left(coalesce(nullif(trim(p_place), ''), '?'), 120);
  v_msg text := left(coalesce(nullif(trim(p_message), ''), '?'), 1000);
  v_det text := left(coalesce(p_detail, ''), 2000);
  v_id bigint;
begin
  update public.app_errors e set count = e.count + 1, last_at = now(), who = v_who
   where e.id = (select x.id from public.app_errors x
                  where x.source = v_src and x.place = v_plc and x.message = v_msg and x.detail = v_det
                  order by x.id desc limit 1)
  returning e.id into v_id;
  if v_id is not null then return v_id; end if;
  insert into public.app_errors (source, who, place, message, detail) values (v_src, v_who, v_plc, v_msg, v_det) returning id into v_id;
  insert into public.bot_outbox (chat, text, keyboard)
  select b.tg_id::bigint,
         left(format(E'⚠️ 확인이 필요합니다 (%s%s)\n[%s] %s%s\n기록 #%s · 웹 [설정] 「문제 기록」 · 같은 알림은 다시 보내지 않습니다',
                     v_src, case when v_who <> '' then ' · ' || v_who else '' end, v_plc, v_msg,
                     case when v_det <> '' then E'\n(' || v_det || ')' else '' end, v_id), 3500),
         jsonb_build_array(jsonb_build_array(jsonb_build_object('text', '확인', 'callback_data', 'e:' || v_id)))
    from public.bot_users b join public.users u on u.name = b.name
   where b.enabled and u.active and u.is_admin;
  delete from public.app_errors where last_at < now() - interval '90 days';
  return v_id;
end;
$$;

-- 텔레그램 [확인] — 켜져 있는 관리자만. 확인한 사람 이름 | null(권한 없음·없는 기록)
create or replace function public.bot_error_resolve(p_id bigint, p_tg text)
returns text language plpgsql security definer set search_path = public as $$
declare
  who text;
begin
  select b.name into who from public.bot_users b join public.users u on u.name = b.name
   where b.tg_id = p_tg and b.enabled and u.active and u.is_admin;
  if who is null then return null; end if;
  update public.app_errors set resolved = true where id = p_id;
  return case when found then who end;
end;
$$;

-- 20261217000600 그대로 + 버튼
create or replace function public.bot_outbox_take()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  out jsonb;
begin
  with gone as (delete from public.bot_outbox where attempts >= 6 returning chat, left(text, 300) as t)
  insert into public.app_errors (source, who, place, message, detail)
  select '서버', '', '텔레그램 알림 보내기', '텔레그램으로 6번 보내지 못해 버렸습니다: ' || t,
         '받는 방 ' || chat || ' — 봇을 막았거나 방에서 나갔을 수 있습니다' from gone;
  with d as (
    update public.bot_outbox set attempts = attempts + 1, next_at = now() + interval '3 minutes'
     where id in (select id from public.bot_outbox where next_at <= now() order by id limit 20 for update skip locked)
    returning *)
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'chat', chat, 'text', text, 'file_name', file_name, 'file_text', file_text,
                                               'keyboard', keyboard) order by id), '[]'::jsonb) into out from d;
  return out;
end;
$$;

-- 20261216000800 그대로 + 추출로 넘어갈 때 "조사DB 업로드 완료"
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
      values (chat, left(head || ' — 전체 로그(조사DB 업로드 + SHP 추출)', 1000), format('iwizard_%s_%s_log.txt', new.id, to_char(new.day, 'YYYYMMDD')), logtext);
    end if;
    msg := case new.status when 'done' then '✅ 완료 — 조사DB 업로드·SHP 추출이 모두 끝났습니다' when 'failed' then '❌ 실패했습니다'
                           when 'needs_review' then '⚠ 확인이 필요합니다(업로드 결과를 확인하세요)' else '취소됐습니다' end
        || E'\n' || head || public.bot_minutes(new.claimed_at, new.updated_at)
        || case when new.status = 'done' then format(E'\nSHP: %s_survey_Data.zip', to_char(new.day, 'YYYYMMDD')) else '' end
        || coalesce(E'\n오류: ' || new.error, '')
        || case when logtext is not null and new.status <> 'cancelled' then E'\n전체 로그는 위 파일에 있습니다.' else '' end;
  elsif new.status is distinct from old.status and new.status = 'pending' and old.status = 'claimed' then
    msg := '⏸ 실행기 연락이 끊겨 다시 대기합니다' || E'\n' || head;
  elsif new.status = 'claimed' and new.stage is distinct from old.stage then
    msg := case new.stage when 'downloading' then '📥 1/4 데이터 받는 중' when 'uploading' then '⬆ 2/4 iWizard 업로드 중'
                          when 'extracting' then E'✅ 조사DB 업로드 완료\n🗺 3/4 SHP 추출 중' when 'publishing' then '☁ 4/4 SHP를 Drive에 올리는 중' end
        || E'\n' || head;
  end if;
  if msg is not null then insert into public.bot_outbox(chat, text) values (chat, left(msg, 8000)); end if;
  return new;
end;
$$;

-- 3) 「텔레그램에서 받기 요청할 때 … 컴퓨터로 받으면 업로더 지정 폴더랑, 내가 텔레그램에서 따로 받을 폴더를 저장할 수 있게」:
--    사람마다 저장한 받는 폴더 하나(/받는폴더 D:\경로). 버튼에서 [업로더 폴더(항목별)] · [저장한 폴더]를 고른다.
create table if not exists public.bot_folders (
  owner text primary key references public.users(name) on update cascade on delete cascade,
  folder text not null check (length(folder) between 3 and 260 and folder ~ '^[A-Za-z]:\\')
);
alter table public.bot_folders enable row level security;
revoke all on public.bot_folders from public, anon, authenticated;

create or replace function public.bot_folder_get(p_owner text)
returns text language sql stable security definer set search_path = public as $$
  select folder from public.bot_folders where owner = p_owner;
$$;

-- p_folder null·'' = 지움. 잘못된 경로면 bad_request
create or replace function public.bot_folder_set(p_owner text, p_folder text)
returns text language plpgsql security definer set search_path = public as $$
begin
  if nullif(trim(coalesce(p_folder, '')), '') is null then
    delete from public.bot_folders where owner = p_owner;
    return null;
  end if;
  if length(trim(p_folder)) not between 3 and 260 or trim(p_folder) !~ '^[A-Za-z]:\\' then raise exception 'bad_request'; end if;
  insert into public.bot_folders (owner, folder) values (p_owner, trim(p_folder))
  on conflict (owner) do update set folder = excluded.folder;
  return trim(p_folder);
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['app_error_report(text,text,text,text,text)', 'bot_error_resolve(bigint,text)', 'bot_outbox_take()', 'iwizard_notify()',
                           'bot_folder_get(text)', 'bot_folder_set(text,text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
