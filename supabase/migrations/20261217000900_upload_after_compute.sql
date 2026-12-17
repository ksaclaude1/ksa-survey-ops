-- 12-17(사용자 「조사db 업로드 완료하고 이 메시지 보내지 말고 해당 업로드 관련 계산까지 끝나고 보내지게 해줘」):
-- 텔레그램 /올리기(pc_jobs kind upload)가 끝나면 바로 "✅"를 보내지 않고, 그 업로드 뒤에 요청된 매일 계산이 끝날 때
-- "올리기 + 계산 결과(+ 확인할 경고)"를 한 번에 보낸다. 예: 12-17 올리기 6번(10:13~10:14:32) 중에 그 앞 계산 run 519가 끝나
-- 경고가 먼저 갔고, 이 업로드의 계산 run 520은 아직 돌고 있었다.
-- 계산이 안 돌면(전원 제출 전 — 오늘 업로드) 10분 뒤 올리기 결과만 보낸다(pc_jobs_tidy, 2분마다 ops_tick이 부름).
-- 러너(ci/compute.py)는 이렇게 기다리는 올리기가 있으면 "확인할 것" 경고를 관리자에게 따로 보내지 않는다(compute_upload_waiting).

alter table public.pc_jobs add column if not exists await_compute boolean not null default false;

-- 올리기 끝: 알림 대신 기다림 표시. 나머지는 20261217000300 그대로.
create or replace function public.pc_job_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  chat bigint := public.bot_chat_for(new.requested_by, new.notify_chat);
  what text := case new.kind when 'etc' then 'ETC 병합본' when 'control' then '통제정보' when 'shp' then 'iWizard SHP'
                             when 'weekly' then '위클리 캡처' else '조사DB' end;
  head text := case when new.kind = 'upload' then format('%s 조사DB 올리기 · %s PC(%s번)', new.day, new.target, new.id)
                    else format('%s %s · %s PC로 받기(%s번)', new.day, what, new.target, new.id) end;
  msg text;
begin
  if new.status is not distinct from old.status then return new; end if;
  if new.kind = 'upload' and new.status = 'done' then
    update public.pc_jobs set await_compute = true where id = new.id; -- 상태가 같아 이 트리거는 다시 아무것도 안 한다
    return new;
  end if;
  if chat is null then return new; end if;
  msg := case new.status
    when 'running' then '📥 ' || head || case when new.kind = 'upload' then E'\n올리는 중… (올리기와 그 계산이 끝나면 한 번에 알려 드립니다)' else E'\n받는 중…' end
    when 'done' then '✅ ' || head || coalesce(E'\n저장: ' || new.result, '')
    when 'failed' then '❌ ' || head || coalesce(E'\n' || new.error, '')
    when 'cancelled' then head || ' — 취소됨' || coalesce(E'\n' || new.error, '') end;
  if msg is not null then insert into public.bot_outbox(chat, text) values (chat, left(msg, 4000)); end if;
  return new;
end;
$$;

-- 기다리는 올리기 하나에 끝 알림(run = 그 업로드 뒤 요청된 계산, null = 계산 안 돎)
create or replace function public.pc_upload_finish_notify(j public.pc_jobs, r public.compute_runs)
returns void language plpgsql security definer set search_path = public as $$
declare
  chat bigint := public.bot_chat_for(j.requested_by, j.notify_chat);
  notes text[];
  msg text := format('✅ %s 조사DB 올리기 · %s PC(%s번)', j.day, j.target, j.id) || coalesce(E'\n' || nullif(j.result, ''), '');
begin
  update public.pc_jobs set await_compute = false where id = j.id;
  if chat is null then return; end if;
  if r.id is null then
    msg := msg || E'\n📊 매일 계산은 아직 안 돌았습니다 — 그날 전원이 올리면(또는 17:00) 자동으로 돕니다.';
  elsif r.status = 'ok' then
    msg := msg || format(E'\n📊 매일 계산 끝(run %s) — 대시보드에 반영됐습니다.', r.id);
  elsif r.status = 'skipped' then
    msg := msg || format(E'\n📊 매일 계산 건너뜀(run %s)', r.id) || coalesce(' — ' || r.error, '');
  else
    msg := msg || format(E'\n❌ 매일 계산 실패(run %s) — 웹 대시보드에서 [계산 다시]를 눌러 주세요.', r.id) || coalesce(E'\n' || left(r.error, 500), '');
  end if;
  if r.id is not null then -- 러너가 관리자에게 따로 보내던 "확인할 것"(ci/compute.py NOTICE_WORDS와 같은 말)
    select array_agg(w) into notes from (
      select w from jsonb_array_elements_text(coalesce(r.warnings, '[]'::jsonb)) w
       where w like '%시트 기록 실패%' or w like '%건너뜀%' limit 6) x;
    if notes is not null then
      msg := msg || E'\n⚠ 확인할 것(웹 계산 기록):\n- ' || array_to_string(notes, E'\n- ');
    end if;
  end if;
  insert into public.bot_outbox(chat, text) values (chat, left(msg, 4000));
end;
$$;

-- 계산이 끝나면: 그날 기다리는 올리기 중 이 계산보다 먼저 시작한 것(= 이 계산이 그 업로드를 담음)에 알림
create or replace function public.compute_runs_upload_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  j public.pc_jobs;
begin
  if new.status is not distinct from old.status or new.status not in ('ok', 'failed', 'skipped') then return new; end if;
  for j in select * from public.pc_jobs
            where kind = 'upload' and await_compute and day = new.day and started_at <= new.requested_at loop
    perform public.pc_upload_finish_notify(j, new);
  end loop;
  return new;
end;
$$;
drop trigger if exists compute_runs_upload_notify on public.compute_runs;
create trigger compute_runs_upload_notify after update on public.compute_runs
  for each row execute function public.compute_runs_upload_notify();

-- 러너용: 그날 계산 결과를 기다리는 텔레그램 올리기(진행 중 포함)가 있는지
create or replace function public.compute_upload_waiting(p_day date)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.pc_jobs where kind = 'upload' and day = p_day
                  and (status in ('pending', 'running') or await_compute));
$$;

-- 2분마다(ops_tick → pc_jobs_tidy): 20261217000100 정리 그대로 + 계산 없이 끝난 올리기
create or replace function public.pc_jobs_tidy()
returns void language plpgsql security definer set search_path = public as $$
declare
  j public.pc_jobs;
begin
  update public.pc_jobs set status = 'failed', error = '업로더 소식 없음(10분) — 그 PC 업로더가 꺼졌을 수 있습니다', finished_at = now(), updated_at = now()
   where status = 'running' and updated_at < now() - interval '10 minutes';
  update public.pc_jobs set status = 'cancelled', error = '하루 동안 그 PC 업로더가 가져가지 않음', finished_at = now(), updated_at = now()
   where status = 'pending' and created_at < now() - interval '1 day';
  delete from public.pc_job_files f using public.pc_jobs j2
   where f.job_id = j2.id and (j2.status in ('done', 'failed', 'cancelled') or f.created_at < now() - interval '1 day');
  -- 10분 지나도 그 업로드 뒤 계산 요청이 없으면(전원 제출 전) 올리기 결과만. 계산이 너무 오래 끝나지 않으면(7시간 — 멈춘 계산은
  -- ops_tick이 6시간에 닫아 트리거로 이미 알림) 그래도 알린다.
  for j in select * from public.pc_jobs p
            where p.kind = 'upload' and p.await_compute
              and ((p.finished_at < now() - interval '10 minutes'
                    and not exists (select 1 from public.compute_runs c where c.day = p.day and c.requested_at >= p.started_at))
                   or p.finished_at < now() - interval '7 hours') loop
    perform public.pc_upload_finish_notify(j, null::public.compute_runs);
  end loop;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['pc_job_notify()', 'pc_upload_finish_notify(public.pc_jobs,public.compute_runs)', 'compute_runs_upload_notify()',
                           'compute_upload_waiting(date)', 'pc_jobs_tidy()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

select public.ai_reader_grant_all(); -- 20261217000800 규칙: 새 칸(await_compute)도 비서가 읽게
