-- 12-17(사용자 「iwizard 업로드 요청도 완료 메시지 만들어주고, 다른 것도 완료 메시지 안 받는 거 있으면 확인해서 만들어줘」):
-- 확인 결과 iWizard·N1·받기·올리기는 이미 완료 알림이 간다(iwizard_notify·n1_notify·pc_job_notify). 빠진 것 = 매일 계산 다시·ETC 병합.
-- 받는 곳은 다른 알림과 같다: 텔레그램에서 요청한 방(notify_chat) > 웹에서 누른 사람의 텔레그램 1:1(bot_chat_for). 자동 계산·자동 병합은 안 알림.
alter table public.compute_runs add column if not exists notify_chat bigint;
alter table public.etc_merges add column if not exists notify_chat bigint;

-- ---------- 매일 계산 ----------
-- 웹 [계산 다시](reason manual)도 누른 사람에게 — 20261105000200 그대로 + 받는 곳
create or replace function public.app_compute_request(p_actor text, p_day date)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Riyadh')::date;
  v_run bigint;
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  if p_day is null or p_day < v_today - 6 or p_day > v_today then raise exception 'bad_request'; end if;
  v_run := public.compute_run_start(p_day, 'manual', p_actor);
  update public.compute_runs set notify_chat = public.bot_chat_for(p_actor, null) where id = v_run;
  return jsonb_build_object('run_id', v_run);
end;
$$;

-- 20261217001000 그대로 + 밀려 닫힌 계산의 알림은 이어서 계산하는 run이 넘겨받는다('실패'로 알리지 않게)
create or replace function public.compute_runs_started() returns trigger language plpgsql as $$
declare
  carried bigint;
begin
  if new.status = 'running' and old.status is distinct from 'running' then
    new.started_at := now();
    select max(notify_chat) into carried from public.compute_runs where status = 'running' and id <> new.id; -- ponytail: 방 하나만 넘김
    update public.compute_runs
       set status = 'failed', finished_at = now(), notify_chat = null,
           error = format('계산 러너가 결과를 적지 못하고 끝났습니다(서버 잠깐 오류 등) — 뒤 계산 run %s가 이어서 계산했습니다', new.id)
     where status = 'running' and id <> new.id;
    new.notify_chat := coalesce(new.notify_chat, carried);
  end if;
  return new;
end;
$$;

create or replace function public.compute_runs_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  notes text[];
  msg text;
begin
  if new.notify_chat is null or new.status is not distinct from old.status or new.status not in ('ok', 'failed', 'skipped') then return new; end if;
  msg := case new.status
    when 'ok' then format('✅ 완료 — %s 매일 계산이 끝났습니다(run %s). 대시보드에 반영됐습니다.', new.day, new.id)
    when 'skipped' then format('📊 %s 매일 계산 건너뜀(run %s)', new.day, new.id) || coalesce(' — ' || new.error, '')
    else format('❌ %s 매일 계산 실패(run %s) — 웹 대시보드에서 [계산 다시]를 눌러 주세요.', new.day, new.id) || coalesce(E'\n' || left(new.error, 500), '') end
    || public.bot_minutes(new.requested_at, coalesce(new.finished_at, now()));
  select array_agg(w) into notes from (
    select w from jsonb_array_elements_text(coalesce(new.warnings, '[]'::jsonb)) w
     where w like '%시트 기록 실패%' or w like '%건너뜀%' limit 6) x;
  if notes is not null then msg := msg || E'\n⚠ 확인할 것(웹 계산 기록):\n- ' || array_to_string(notes, E'\n- '); end if;
  insert into public.bot_outbox(chat, text) values (new.notify_chat, left(msg, 4000));
  return new;
end;
$$;
drop trigger if exists compute_runs_notify on public.compute_runs;
create trigger compute_runs_notify after update on public.compute_runs for each row execute function public.compute_runs_notify();

-- ---------- ETC 병합 ----------
-- 웹 [다시 병합]·[오늘 마감]도 누른 사람에게 — 20261209000200 그대로 + 받는 곳
create or replace function public.app_etc_merge_request(p_actor text, p_day date)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  v_seq bigint;
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  if p_day is null or p_day > (now() at time zone 'Asia/Riyadh')::date then raise exception 'bad_request'; end if;
  v_seq := public.etc_merge_queue(p_day, true, true);
  update public.etc_merges set notify_chat = coalesce(public.bot_chat_for(p_actor, null), notify_chat) where day = p_day;
  return v_seq;
end; $$;

-- 날짜마다 한 줄을 다시 쓰므로 알리고 나면 받는 곳을 비운다(before 트리거)
create or replace function public.etc_merges_notify()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.notify_chat is null or new.status is not distinct from old.status or new.status not in ('완료', '실패', '없음') then return new; end if;
  insert into public.bot_outbox(chat, text) values (new.notify_chat, left(case new.status
    when '완료' then format('✅ 완료 — %s ETC 병합이 끝났습니다', new.day)
                     || coalesce(format(E'\n파일 %s개', new.files), '') || coalesce(format(' · %s MB', round(new.size / 1048576.0, 1)), '')
                     || coalesce(E'\n' || new.file_name, '') || E'\n업로더 「ETC 받기」로 받을 수 있습니다.'
    when '없음' then format('%s ETC 병합: 합칠 ETC가 없습니다(그날 올린 etc.db 없음)', new.day)
    else format('❌ %s ETC 병합 실패 — 웹에서 [다시 병합]을 눌러 주세요.', new.day) || coalesce(E'\n' || new.error, '') end
    || public.bot_minutes(new.requested_at, coalesce(new.finished_at, now())), 4000));
  new.notify_chat := null;
  return new;
end;
$$;
drop trigger if exists etc_merges_notify on public.etc_merges;
create trigger etc_merges_notify before update on public.etc_merges for each row execute function public.etc_merges_notify();

-- 텔레그램에서 요청한 것은 그 방으로 — 20261216000600 그대로 + 계산(run id)·ETC(날짜)
create or replace function public.bot_set_notify(p_kind text, p_id bigint, p_chat bigint)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_kind = 'iwizard' then update public.iwizard_requests set notify_chat = p_chat where id = p_id;
  elsif p_kind = 'n1' then update public.n1_requests set notify_chat = p_chat where id = p_id;
  elsif p_kind = 'compute' then update public.compute_runs set notify_chat = p_chat where id = p_id;
  else raise exception 'bad_request'; end if;
end;
$$;

create or replace function public.bot_set_notify_etc(p_day date, p_chat bigint)
returns void language sql security definer set search_path = public as $$
  update public.etc_merges set notify_chat = p_chat where day = p_day and status in ('대기', '병합 중');
$$;

do $$
declare
  f text;
begin
  foreach f in array array['app_compute_request(text,date)', 'compute_runs_notify()', 'app_etc_merge_request(text,date)', 'etc_merges_notify()',
                           'bot_set_notify(text,bigint,bigint)', 'bot_set_notify_etc(date,bigint)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

-- 20261217000800 그대로 + 새 텔레그램 방 번호 칸(compute_runs·etc_merges notify_chat)도 비서가 못 읽게
create or replace function public.ai_reader_grant_all()
returns void language plpgsql as $$
declare
  t record;
  cols text;
  secret constant jsonb := '{"users": ["pin_entry"], "iwizard_requests": ["claim_token", "notify_chat"],
                             "n1_requests": ["notify_chat"], "pc_jobs": ["notify_chat"],
                             "compute_runs": ["notify_chat"], "etc_merges": ["notify_chat"]}';
begin
  if not exists (select 1 from pg_roles where rolname = 'ai_reader') then
    return;
  end if;
  for t in select c.relname, c.relkind, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind in ('r', 'v', 'm')
              and c.relname not in ('settings', 'api_keys', 'api_webhooks', 'api_webhook_log', 'login_failures', 'control_info_par',
                                    'n1_upload_par', 'boundary_overwrites', 'boundary_overwrite_parts', 'upload_rename_locks',
                                    'recompute_backup', 'pc_job_files')
              and c.relname not like 'bot\_%' and c.relname not like 'backup\_%' loop
    if secret ? t.relname then
      execute format('revoke select on public.%I from ai_reader', t.relname);
      select string_agg(quote_ident(column_name), ', ') into cols from information_schema.columns
       where table_schema = 'public' and table_name = t.relname
         and not (column_name = any (array(select jsonb_array_elements_text(secret -> t.relname))));
      execute format('grant select (%s) on public.%I to ai_reader', cols, t.relname);
    else
      execute format('grant select on public.%I to ai_reader', t.relname);
    end if;
    if t.relkind = 'r' and t.relrowsecurity then
      execute format('drop policy if exists ai_reader_read on public.%I', t.relname);
      execute format('create policy ai_reader_read on public.%I for select to ai_reader using (true)', t.relname);
    end if;
  end loop;
end;
$$;
revoke all on function public.ai_reader_grant_all() from public, anon, authenticated;

select public.ai_reader_grant_all();
