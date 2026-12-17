-- 12-17 사용자 「claude ai가 대시보드 등 우리 전체 프로세스 및 데이터를 못 읽고 있어」:
-- 20261216000300_ai_reader 는 그때 있던 '표'만 열었다. 그래서 안 보였던 것 =
--   v_boundaries(대시보드 바운더리 상태·완료일·연장 — 뷰라서 빠짐), 뒤에 생긴 표(pc_jobs·pc_workers·app_errors·storage_*),
--   칸 단위로 연 표(iwizard_requests)의 뒤에 생긴 칸(full_log·wizard_at 등).
-- 같은 규칙(비밀 표·칸 제외, RLS면 ai_reader 읽기 정책)을 함수로 두고 지금 한 번 돈다.
-- ※ 앞으로 표·뷰를 새로 만들거나 v_boundaries를 다시 만드는 마이그레이션은 끝에 select public.ai_reader_grant_all(); 를 부른다.
create or replace function public.ai_reader_grant_all()
returns void language plpgsql as $$
declare
  t record;
  cols text;
  -- 칸 단위로 빼는 것: PIN·선점 토큰, 텔레그램 방 번호
  secret constant jsonb := '{"users": ["pin_entry"], "iwizard_requests": ["claim_token", "notify_chat"],
                             "n1_requests": ["notify_chat"], "pc_jobs": ["notify_chat"]}';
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
      execute format('revoke select on public.%I from ai_reader', t.relname); -- 표 전체로 열려 있었으면 칸 단위로 바꾼다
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
