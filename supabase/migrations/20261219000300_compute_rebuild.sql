-- 12-19 매일 계산 다시 쌓기(설계 docs/superpowers/specs/2026-12-19-bot-full-control-design.md §6.7 — 조사DB 삭제 묶음):
-- 엔진은 그날 그 바운더리 이름의 rst(또는 GPS)가 있을 때만 줄을 낸다(engine/compute_city.py rst_status) — 조사DB를 지우고 자동 칸을
-- 되돌린 바운더리는 그날 다른 증거가 없으면 다시 안 쌓여 진행예정·0으로 남았다. 여기 (도시, 날, 바운더리)를 넣으면 러너(ci/compute.py)가
-- 그날 계산 때 증거가 없어도 앞 날까지 센 링크로 줄을 내고(force), 도시 기록이 끝나면 그 줄만 지운다(실패면 남겨 다음 계산이 다시 쓴다).
-- 비서의 db_change(ai_writer)는 못 쓴다 — 넣는 건 bot_submission_delete(보안 정의자)만.
create table public.compute_rebuild (
  city_id bigint not null references public.cities (id) on delete cascade,
  day date not null,
  bid text not null,
  created_at timestamptz not null default now(),
  primary key (city_id, day, bid)
  -- 바운더리 FK는 두지 않는다: 두면 db_change가 boundaries 지우기를 거절한다(바꿀 수 없는 표로 cascade). 없어진 bid는 엔진이 건너뛰고
  -- 러너가 읽은 것을 다 지우므로 남지 않는다.
);
alter table public.compute_rebuild enable row level security;
revoke all on public.compute_rebuild from public, anon, authenticated;

create function public.compute_rebuild_bids(p_city bigint, p_day date)
returns text[] language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(bid order by bid), '{}') from public.compute_rebuild where city_id = p_city and day = p_day;
$$;

-- 그 계산이 읽어 쓴 바운더리만 지운다(읽은 뒤 새로 들어온 줄은 남음)
create function public.compute_rebuild_done(p_city bigint, p_day date, p_bids text[])
returns int language sql security definer set search_path = public as $$
  with d as (delete from public.compute_rebuild where city_id = p_city and day = p_day and bid = any (p_bids) returning 1)
  select count(*)::int from d;
$$;

revoke all on function public.compute_rebuild_bids(bigint, date) from public, anon, authenticated;
revoke all on function public.compute_rebuild_done(bigint, date, text[]) from public, anon, authenticated;
grant execute on function public.compute_rebuild_bids(bigint, date) to service_role;
grant execute on function public.compute_rebuild_done(bigint, date, text[]) to service_role;

-- 20261219000200 그대로 + 빼는 표에 compute_rebuild(비서가 계산 목록을 날 DB로 못 만지게)
create or replace function public.ai_writer_grant_all()
returns void language plpgsql as $$
declare
  t record;
  cols text;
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
                                    'recompute_backup', 'pc_job_files', 'compute_rebuild')
              and c.relname not like 'bot\_%' and c.relname not like 'backup\_%' loop
    if secret ? t.relname then
      execute format('revoke select, insert, update on public.%I from ai_writer', t.relname);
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

select public.ai_reader_grant_all();
select public.ai_writer_grant_all();
