-- 12-16 왓츠앱 비서 자유 조회(사용자 선택 「읽기·분석 + 정해진 명령만」): 비서의 SQL은 이 역할로만 돈다(왓츠앱 함수가
-- 트랜잭션 안에서 set local role ai_reader + 읽기 전용 + 10초). 쓰기 권한이 없어 DB가 막는다.
-- 보이는 것 = 이 마이그레이션 때 있던 업무 표(뒤에 생기는 표는 안 보임 — 기본 거절). 아래는 아예 안 보인다:
--   settings(PAR·키 등), api_keys·api_webhooks·api_webhook_log(키 해시·웹훅 주소·비밀), login_failures, control_info_par·n1_upload_par(PAR),
--   boundary_overwrites·boundary_overwrite_parts·upload_rename_locks(토큰), bot_*(비서 대화·텔레그램 ID), backup_*·recompute_backup(옛 백업)
-- 칸 단위: users.pin_entry, iwizard_requests.claim_token 은 빼고.
-- RLS가 켜진 표는 ai_reader만 읽는 정책(using true)을 둔다(정책이 없으면 0행).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'ai_reader') then
    create role ai_reader nologin;
  end if;
  -- 함수 연결(postgres)이 set role ai_reader 하려고. 리뷰: PG16+는 create role 한 쪽에 ADMIN만(SET 없음) 자동으로 붙여
  -- 'member' 검사는 참이 된다 — SET 권한으로 본다.
  if exists (select 1 from pg_roles where rolname = 'postgres') and not pg_has_role('postgres', 'ai_reader', 'SET') then
    if current_setting('server_version_num')::int >= 160000 then
      execute 'grant ai_reader to postgres with inherit false, set true';
    else
      execute 'grant ai_reader to postgres';
    end if;
  end if;
end;
$$;

grant usage on schema public to ai_reader;

do $$
declare
  t record;
  cols text;
  secret constant jsonb := '{"users": ["pin_entry"], "iwizard_requests": ["claim_token"]}';
begin
  for t in select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind = 'r'
              and c.relname not in ('settings', 'api_keys', 'api_webhooks', 'api_webhook_log', 'login_failures', 'control_info_par',
                                    'n1_upload_par', 'boundary_overwrites', 'boundary_overwrite_parts', 'upload_rename_locks',
                                    'recompute_backup')
              and c.relname not like 'bot\_%' and c.relname not like 'backup\_%' loop
    if secret ? t.relname then
      select string_agg(quote_ident(column_name), ', ') into cols from information_schema.columns
       where table_schema = 'public' and table_name = t.relname
         and not (column_name = any (array(select jsonb_array_elements_text(secret -> t.relname))));
      execute format('grant select (%s) on public.%I to ai_reader', cols, t.relname);
    else
      execute format('grant select on public.%I to ai_reader', t.relname);
    end if;
    if t.relrowsecurity then
      execute format('drop policy if exists ai_reader_read on public.%I', t.relname);
      execute format('create policy ai_reader_read on public.%I for select to ai_reader using (true)', t.relname);
    end if;
  end loop;
end;
$$;
