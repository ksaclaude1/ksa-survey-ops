-- 12-19 비서 전체 권한 최종 리뷰 고침(설계 docs/superpowers/specs/2026-12-19-bot-full-control-design.md §6.4·6.5):
-- I1) ai_writer는 users를 읽기만 — db_change로 is_admin·is_owner·hidden·active를 바꾸면 web_action의 관리자·소유자 규칙을 건너뛴다.
--     사용자 관리는 web_action(user_save 등)으로만. 읽기 칸은 그대로(pin_entry 빼고).
-- I2) 비밀 칸을 ai_reader(20261217001200)와 같게 — compute_runs·etc_merges의 notify_chat(텔레그램 방 번호)도 못 보고 못 쓴다.
-- M1) 멈춘 기록 청소를 2분 청소(ops_tick)에: [실행] 뒤 30분 넘게 running인 바꾸기 → failed, 2시간 넘게 결과 없는 코드 고치기 → failed + 요청한 방에 알림.

-- 20261219000300 그대로 + 비밀 칸 compute_runs·etc_merges notify_chat + users 읽기만
create or replace function public.ai_writer_grant_all()
returns void language plpgsql as $$
declare
  t record;
  cols text;
  secret constant jsonb := '{"users": ["pin_entry"], "iwizard_requests": ["claim_token", "notify_chat"],
                             "n1_requests": ["notify_chat"], "pc_jobs": ["notify_chat"],
                             "compute_runs": ["notify_chat"], "etc_merges": ["notify_chat"]}';
begin
  if not exists (select 1 from pg_roles where rolname = 'ai_writer') then
    return;
  end if;
  for t in select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind = 'r'
              and c.relname not in ('settings', 'api_keys', 'api_webhooks', 'api_webhook_log', 'login_failures', 'control_info_par',
                                    'n1_upload_par', 'boundary_overwrites', 'boundary_overwrite_parts', 'upload_rename_locks',
                                    'recompute_backup', 'pc_job_files', 'compute_rebuild')
              and c.relname not like 'bot\_%' and c.relname not like 'backup\_%' loop
    if secret ? t.relname then
      -- 표·칸 권한을 다 지운 뒤(표 권한을 지우면 같은 종류의 칸 권한도 지워진다) 지금 칸으로 다시 — 예전에 준 delete(users)도 여기서 빠진다
      execute format('revoke all on public.%I from ai_writer', t.relname);
      select string_agg(quote_ident(column_name), ', ') into cols from information_schema.columns
       where table_schema = 'public' and table_name = t.relname
         and not (column_name = any (array(select jsonb_array_elements_text(secret -> t.relname))));
      if t.relname = 'users' then
        execute format('grant select (%s) on public.users to ai_writer', cols);
      else
        execute format('grant select (%1$s), insert (%1$s), update (%1$s) on public.%2$I to ai_writer', cols, t.relname);
        execute format('grant delete on public.%I to ai_writer', t.relname);
      end if;
    else
      execute format('grant select, insert, update, delete on public.%I to ai_writer', t.relname);
    end if;
    if t.relrowsecurity then
      execute format('drop policy if exists ai_writer_all on public.%I', t.relname);
      execute format('create policy ai_writer_all on public.%I for all to ai_writer using (true) with check (true)', t.relname);
    end if;
  end loop;
  execute 'grant usage, select on all sequences in schema public to ai_writer';
end;
$$;
revoke all on function public.ai_writer_grant_all() from public, anon, authenticated;

-- ---------- M1) 멈춘 바꾸기·코드 고치기 ----------
create or replace function public.bot_stuck_sweep()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n_ch int := 0; n_fx int := 0;
  r record;
begin
  -- [실행]을 누른 뒤 함수가 끊김(시간 초과·배포): 시작 시각 칸이 없어 만든 시각으로 본다 — [실행]은 만든 뒤 10분 안이라 40분 전에 만든 running = 30분 넘게 돈 것
  update public.bot_changes set status = 'failed', result = '실행 중 끊김 — 바뀐 것이 있는지 확인 필요', executed_at = now()
   where status = 'running' and created_at < now() - interval '40 minutes';
  get diagnostics n_ch = row_count;
  -- 코드 고치기: 러너 상한 30분 + 결과 보내기 — 2시간 넘게 queued면 결과가 안 온다(러너가 못 돎·결과 못 보냄)
  for r in
    update public.bot_fixes set status = 'failed'
     where status = 'queued' and created_at < now() - interval '2 hours'
    returning id, chat
  loop
    n_fx := n_fx + 1;
    if r.chat is not null then
      insert into public.bot_outbox (chat, text)
      values (r.chat, format(E'🛠 코드 고치기 #%s — 2시간이 지나도 GitHub 결과가 오지 않아 실패로 닫았습니다.\nGitHub Actions의 「AI 코드 고치기」 기록을 확인하고(PR이 생겼으면 GitHub에서 닫기), 필요하면 다시 맡겨 주세요.', r.id));
    end if;
  end loop;
  return jsonb_build_object('changes', n_ch, 'fixes', n_fx);
end;
$$;

-- 20261217000600 그대로 + 끝에 bot_stuck_sweep(돌려주는 값은 그대로)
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

  -- 12-19: 비서 바꾸기·코드 고치기 멈춘 것
  perform public.bot_stuck_sweep();

  return jsonb_build_object('iwizard', n_iw, 'pc_jobs', n_pc, 'compute', n_cr, 'etc', n_etc);
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_stuck_sweep()', 'ops_tick()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

select public.ai_reader_grant_all();
select public.ai_writer_grant_all();
