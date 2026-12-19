-- 12-19 비서 전체 권한 db_change(설계 docs/superpowers/specs/2026-12-19-bot-full-control-design.md §6.4): 비서의 DB 바꾸기는 이 역할로만 돈다
-- (telegram 함수가 트랜잭션 안에서 set local role ai_writer + 15초, 미리보기는 끝에 rollback). 막는 건 DB 권한이 한다.
-- 바꿀 수 있는 것 = ai_reader_grant_all과 같은 제외 목록 밖의 표(relkind 'r'만 — 뷰 없음)에 select·insert·update·delete.
--   빼는 표: settings, api_*, login_failures, *_par, boundary_overwrite*, upload_rename_locks, recompute_backup, pc_job_files, bot_*, backup_*
--   비밀 칸은 ai_reader와 같다(설계 6.4 「ai_reader가 볼 수 있는 표·칸」): users.pin_entry, iwizard_requests.claim_token·notify_chat,
--   n1_requests·pc_jobs.notify_chat — 그 표는 칸 단위 select·insert·update(delete는 칸 단위가 없어 표 단위).
--   RLS가 켜진 표는 ai_writer만 되는 정책(정책이 없으면 0행).
-- ※ 앞으로 표를 새로 만드는 마이그레이션은 끝에 select public.ai_writer_grant_all(); 도 부른다(뒤에 생기는 표는 기본 거절).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'ai_writer') then
    create role ai_writer nologin;
  end if;
  -- 함수 연결(postgres)이 set role ai_writer 하려고 — 20261216000300 ai_reader와 같은 방식(PG16+는 SET 권한으로)
  if exists (select 1 from pg_roles where rolname = 'postgres') and not pg_has_role('postgres', 'ai_writer', 'SET') then
    if current_setting('server_version_num')::int >= 160000 then
      execute 'grant ai_writer to postgres with inherit false, set true';
    else
      execute 'grant ai_writer to postgres';
    end if;
  end if;
end;
$$;

grant usage on schema public to ai_writer;

create or replace function public.ai_writer_grant_all()
returns void language plpgsql as $$
declare
  t record;
  cols text;
  -- 칸 단위로 빼는 것: PIN·선점 토큰, 텔레그램 방 번호(20261217000800 ai_reader_grant_all과 같게)
  secret constant jsonb := '{"users": ["pin_entry"], "iwizard_requests": ["claim_token", "notify_chat"],
                             "n1_requests": ["notify_chat"], "pc_jobs": ["notify_chat"]}';
begin
  if not exists (select 1 from pg_roles where rolname = 'ai_writer') then
    return;
  end if;
  for t in select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind = 'r'
              and c.relname not in ('settings', 'api_keys', 'api_webhooks', 'api_webhook_log', 'login_failures', 'control_info_par',
                                    'n1_upload_par', 'boundary_overwrites', 'boundary_overwrite_parts', 'upload_rename_locks',
                                    'recompute_backup', 'pc_job_files')
              and c.relname not like 'bot\_%' and c.relname not like 'backup\_%' loop
    if secret ? t.relname then
      execute format('revoke select, insert, update on public.%I from ai_writer', t.relname); -- 칸 권한도 함께 지운 뒤 지금 칸으로 다시
      select string_agg(quote_ident(column_name), ', ') into cols from information_schema.columns
       where table_schema = 'public' and table_name = t.relname
         and not (column_name = any (array(select jsonb_array_elements_text(secret -> t.relname))));
      execute format('grant select (%1$s), insert (%1$s), update (%1$s) on public.%2$I to ai_writer', cols, t.relname);
      execute format('grant delete on public.%I to ai_writer', t.relname);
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

select public.ai_writer_grant_all();
