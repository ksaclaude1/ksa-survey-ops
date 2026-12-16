-- 12-17 점검(사용자 「발생할 수 있는 모든 일을 시뮬레이션해서 아무 조치 못하는 오류를 최소화 · 사람이 직접 할 수 있게 친절한 알림 · 텔레그램」):
-- 1) 멈춘 요청 청소를 서버가 2분마다 직접(pg_cron) — 예전엔 실행기·업로더가 연락할 때만 돌아서, 랩탑·PC가 죽으면 '진행 중'이 영영 남았다.
--    상태가 바뀌면 기존 트리거가 요청한 사람에게 알리고, 관리자에게는 app_error_report로(할 일 포함).
-- 2) 텔레그램 알림(bot_outbox)은 보낸 뒤에만 지운다(보내다 끊기면 3분 뒤 다시, 6번 실패면 문제 기록에) + 밤에도 나가게 pg_cron이 telegram 함수를 깨운다.
-- 3) 업로더가 늦게 '끝남'을 보고하면(서버가 이미 '소식 없음 실패'로 닫은 뒤) 끝남으로 바로잡는다.

-- ---------- 2) 알림 보내기 ----------
alter table public.bot_outbox add column if not exists attempts int not null default 0;
alter table public.bot_outbox add column if not exists next_at timestamptz not null default now();

drop function if exists public.bot_outbox_take();
create or replace function public.bot_outbox_take()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  out jsonb;
begin
  -- 6번 보내도 안 된 글: 버리고 기록만(알림으로 또 보내면 같은 이유로 막힌다)
  with gone as (delete from public.bot_outbox where attempts >= 6 returning chat, left(text, 300) as t)
  insert into public.app_errors (source, who, place, message, detail)
  select '서버', '', '텔레그램 알림 보내기', '텔레그램으로 6번 보내지 못해 버렸습니다: ' || t,
         '받는 방 ' || chat || ' — 봇을 막았거나 방에서 나갔을 수 있습니다' from gone;
  with d as (
    update public.bot_outbox set attempts = attempts + 1, next_at = now() + interval '3 minutes'
     where id in (select id from public.bot_outbox where next_at <= now() order by id limit 20 for update skip locked)
    returning *)
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'chat', chat, 'text', text, 'file_name', file_name, 'file_text', file_text)
                            order by id), '[]'::jsonb) into out from d;
  return out;
end;
$$;

-- 보낸 것만 지운다
create or replace function public.bot_outbox_done(p_ids bigint[])
returns void language sql security definer set search_path = public as $$
  delete from public.bot_outbox where id = any(coalesce(p_ids, '{}'));
$$;

-- ---------- 3) 늦은 '끝남' 바로잡기 ----------
create or replace function public.app_pc_job_update(p_actor text, p_id bigint, p_status text, p_result text default null, p_error text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  if p_status not in ('running', 'done', 'failed') then raise exception 'bad_request'; end if;
  update public.pc_jobs
     set status = p_status, result = coalesce(left(p_result, 2000), result),
         error = case when p_status = 'failed' then left(p_error, 2000) when p_status = 'done' then null else error end,
         finished_at = case when p_status in ('done', 'failed') then now() else finished_at end, updated_at = now()
   where id = p_id and target = p_actor
     and (status = 'running'
          -- 12-17: 서버가 '소식 없음'으로 먼저 닫았어도 일은 끝났을 수 있다 — 끝남 보고는 받는다(알림이 ✅로 다시 간다)
          or (p_status = 'done' and status = 'failed' and error like '업로더 소식 없음%'));
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if;
  if p_status in ('done', 'failed') then delete from public.pc_job_files where job_id = p_id; end if;
  return '{}'::jsonb;
end;
$$;

-- ---------- 1) 멈춘 요청 청소 ----------
-- 계산 실제 시작 시각(queued로 오래 기다리다 시작한 run을 '오래 돈 것'으로 잘못 닫지 않게)
alter table public.compute_runs add column if not exists started_at timestamptz;
create or replace function public.compute_runs_started() returns trigger language plpgsql as $$
begin
  if new.status = 'running' and old.status is distinct from 'running' then new.started_at := now(); end if;
  return new;
end;
$$;
drop trigger if exists compute_runs_started on public.compute_runs;
create trigger compute_runs_started before update on public.compute_runs for each row execute function public.compute_runs_started();

create or replace function public.ops_tick()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n_iw int := 0; n_pc int := 0; n_cr int := 0; n_etc int := 0;
  r record;
begin
  -- iWizard: 실행기 소식 30분 없음(claim이 하던 것과 같은 규칙) — 받기 단계면 다시 대기, 그 뒤면 확인 필요
  for r in
    update public.iwizard_requests
       set status = case when stage is null or stage = 'downloading' then 'pending' else 'needs_review' end,
           error = case when stage is null or stage = 'downloading' then error else '실행기 연락이 끊겼습니다 — iWizard 업로드 결과를 확인하세요' end,
           claim_token = case when stage is null or stage = 'downloading' then null else claim_token end,
           updated_at = now()
     where status = 'claimed' and coalesce(updated_at, claimed_at) < now() - interval '30 minutes'
    returning id, day, status
  loop
    n_iw := n_iw + 1;
    if r.status = 'needs_review' then
      perform public.app_error_report('서버', '', 'iWizard 업로드 ' || r.id || '번',
        '회사 랩탑 실행기 소식이 30분 없어 멈췄습니다(꺼짐·절전·인터넷 끊김). 랩탑에서 iWizard 업로드 결과를 확인하고, 안 올라갔으면 다시 요청하세요.',
        r.day::text);
    end if;
  end loop;
  -- iWizard: 대기 20분 넘게 아무 실행기도 안 가져감 — 한 번만(20~22분 사이 차례) 알림
  for r in select id, day from public.iwizard_requests
            where status = 'pending' and created_at between now() - interval '22 minutes' and now() - interval '20 minutes'
  loop
    perform public.app_error_report('서버', '', 'iWizard 업로드 ' || r.id || '번',
      '20분째 아무 실행기도 가져가지 않았습니다. 회사 랩탑이 켜져 있는지, 실행기가 돌고 있는지, iWizard가 이미 열려 있지 않은지 확인하세요.',
      r.day::text);
  end loop;

  -- N1: 업로더 소식 10분 없음(트리거가 요청한 사람에게 알림)
  perform public.n1_close_stale();
  -- 텔레그램 PC 받기·올리기: 기존 정리 + 대기 15분인데 그 PC 업로더가 5분 넘게 연락 없음 → 취소(이유와 할 일)
  perform public.pc_jobs_tidy();
  update public.pc_jobs j
     set status = 'cancelled', finished_at = now(), updated_at = now(),
         error = '그 PC 업로더가 꺼져 있어 15분 동안 가져가지 못했습니다 — PC에서 업로더를 켜고 「텔레그램 받기 요청 받기」를 확인한 뒤 다시 요청하세요'
   where j.status = 'pending' and j.created_at < now() - interval '15 minutes'
     and not exists (select 1 from public.pc_workers w where w.name = j.target and w.seen_at > now() - interval '5 minutes');
  get diagnostics n_pc = row_count;

  -- 매일 계산: 'running'이 시작한 지 6시간 넘음(러너 상한 330분 — 죽거나 취소됨) → 실패로 닫고 알림.
  -- 시작 시각(started_at)이 없던 옛 줄은 요청 뒤 12시간. 'queued'는 다음 러너가 집어 가는 것이라 바꾸지 않고 3시간째에 한 번만 알림.
  for r in
    update public.compute_runs
       set status = 'failed', finished_at = now(), error = '계산 러너 소식이 끊겨 멈춤으로 닫았습니다'
     where status = 'running'
       and ((started_at is not null and started_at < now() - interval '6 hours')
            or (started_at is null and requested_at < now() - interval '12 hours'))
    returning id, day
  loop
    n_cr := n_cr + 1;
    perform public.app_error_report('서버', '', '매일 계산 ' || r.day,
      '계산 러너가 중간에 멈췄습니다(취소·시간 초과·서버 오류) — 웹 대시보드에서 [계산 다시]를 눌러 주세요. 계속되면 GitHub Actions 기록을 확인하세요.', 'run ' || r.id);
  end loop;
  for r in select id, day from public.compute_runs
            where status = 'queued' and requested_at between now() - interval '182 minutes' and now() - interval '180 minutes'
  loop
    perform public.app_error_report('서버', '', '매일 계산 ' || r.day,
      '계산 요청이 3시간째 시작되지 않았습니다(GitHub 러너가 안 돎) — 웹 [계산 다시]를 누르거나 GitHub Actions가 멈췄는지 확인하세요.', 'run ' || r.id);
  end loop;

  -- ETC 병합: '병합 중' 80분 넘음(러너 상한 60분) → 실패로 닫고 알림. '대기' 90분째는 한 번만 알림(상태는 그대로).
  for r in
    update public.etc_merges
       set status = '실패', finished_at = now(), error = '병합 러너 소식이 끊겨 멈춤으로 닫았습니다 — 다시 병합 요청하세요'
     where status = '병합 중' and coalesce(started_at, requested_at) < now() - interval '80 minutes'
    returning day
  loop
    n_etc := n_etc + 1;
    perform public.app_error_report('서버', '', 'ETC 병합 ' || r.day,
      'ETC 병합 러너가 중간에 멈췄습니다 — 업로더 또는 웹에서 ETC 병합을 다시 요청해 주세요.', '');
  end loop;
  for r in select day from public.etc_merges
            where status = '대기' and requested_at between now() - interval '92 minutes' and now() - interval '90 minutes'
  loop
    perform public.app_error_report('서버', '', 'ETC 병합 ' || r.day,
      'ETC 병합 요청이 90분째 시작되지 않았습니다(GitHub 러너) — 다시 병합 요청하거나 GitHub Actions를 확인하세요.', '');
  end loop;

  return jsonb_build_object('iwizard', n_iw, 'pc_jobs', n_pc, 'compute', n_cr, 'etc', n_etc);
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_outbox_take()', 'bot_outbox_done(bigint[])', 'ops_tick()',
                           'app_pc_job_update(text,bigint,text,text,text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

-- ---------- pg_cron: 2분마다 청소 + 쌓인 알림이 있으면 telegram 함수를 깨워 보내게 ----------
-- 깨우기용 비밀값은 텔레그램 웹훅과 같은 TG_SECRET — 사용자가 한 번 SQL 편집기에서:
--   select vault.create_secret('<TG_SECRET과 같은 값>', 'tg_secret');
-- 없으면 청소만 하고 알림은 예전처럼 업로더·실행기가 연락할 때 나간다. pg_cron·pg_net 없는 곳(테스트)은 건너뛴다.
do $outer$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron')
     or not exists (select 1 from pg_available_extensions where name = 'pg_net') then
    raise notice 'pg_cron/pg_net 없음 — ops_tick cron 건너뜀';
    return;
  end if;
  create extension if not exists pg_cron;
  create extension if not exists pg_net with schema extensions;

  create or replace function public.ops_cron() returns void
  language plpgsql security definer set search_path = '' as $f$
  declare
    v_secret text;
  begin
    begin
      perform public.ops_tick();
    exception when others then
      raise warning 'ops_tick 실패: %', sqlerrm;
    end;
    if not exists (select 1 from public.bot_outbox where next_at <= now()) then return; end if;
    select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'tg_secret' limit 1;
    if v_secret is null then return; end if;
    perform net.http_post(
      url := 'https://uzyghxjsqrynzbiqjsnw.supabase.co/functions/v1/telegram',
      body := jsonb_build_object('ksa_tick', true),
      headers := jsonb_build_object('X-Telegram-Bot-Api-Secret-Token', v_secret, 'Content-Type', 'application/json'));
  end $f$;
  revoke all on function public.ops_cron() from public, anon, authenticated;

  perform cron.unschedule(jobname) from cron.job where jobname = 'ops_tick';
  perform cron.schedule('ops_tick', '*/2 * * * *', 'select public.ops_cron()');
end
$outer$;
