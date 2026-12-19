-- 12-19 비서 전체 권한(설계 docs/superpowers/specs/2026-12-19-bot-full-control-design.md §6.1~6.3):
-- bot_full_control = 전체 권한 줄 — 웹 [설정] 저장(app_bot_users_set이 bot_users를 통째로 지움)·로그아웃에 안 지워지게 따로 둔다.
--                    전체 권한 = 여기에 그 tg_id가 있음 + bot_users에서 같은 name + users.is_admin (대화방 private은 함수가 본다).
-- bot_changes / bot_change_rows = 바꾸기 미리보기·실행·되돌리기 기록(30일 보관). 모두 서비스 키 전용(RLS, grant 없음).
create table if not exists public.bot_full_control (
  tg_id text primary key check (tg_id ~ '^[0-9]{3,20}$'),
  name text not null references public.users(name) on update cascade on delete cascade
);
alter table public.bot_full_control enable row level security;
revoke all on public.bot_full_control from public, anon, authenticated;

insert into public.bot_full_control (tg_id, name)
select tg_id, name from public.bot_users where name = '배준호' on conflict do nothing;

-- 20261216000200의 정의 + 'full_control' (나머지 키 그대로)
create or replace function public.bot_user_by_tg(p_tg text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('name', w.name, 'is_admin', u.is_admin, 'can_command', w.can_command and u.is_admin,
                            'full_control', exists (select 1 from public.bot_full_control f where f.tg_id = p_tg and f.name = w.name) and u.is_admin)
    from public.bot_users w join public.users u on u.name = w.name
   where w.tg_id = p_tg and w.enabled and u.active;
$$;

create table if not exists public.bot_changes (
  id bigserial primary key,
  who text,
  tg_id text,
  chat bigint,
  kind text check (kind in ('db', 'web', 'drive', 'recipe', 'github', 'code_fix', 'undo')),
  summary text,
  detail jsonb,
  preview jsonb,
  msg int,
  status text not null default 'previewed'
    check (status in ('previewed', 'running', 'executed', 'failed', 'expired', 'cancelled', 'undone')),
  result text,
  undo_of bigint,
  created_at timestamptz not null default now(),
  executed_at timestamptz
);
create index if not exists bot_changes_created_at on public.bot_changes (created_at);
alter table public.bot_changes enable row level security;
revoke all on public.bot_changes from public, anon, authenticated;

create table if not exists public.bot_change_rows (
  change_id bigint not null references public.bot_changes(id) on delete cascade,
  seq int,
  tbl text,
  op text check (op in ('insert', 'update', 'delete')),
  pk jsonb,
  old_row jsonb,
  new_row jsonb
);
create index if not exists bot_change_rows_change on public.bot_change_rows (change_id, seq);
alter table public.bot_change_rows enable row level security;
revoke all on public.bot_change_rows from public, anon, authenticated;

create or replace function public.bot_change_create(p_who text, p_tg text, p_chat bigint, p_kind text, p_summary text,
                                                    p_detail jsonb, p_preview jsonb, p_undo_of bigint default null)
returns bigint language sql security definer set search_path = public as $$
  insert into public.bot_changes (who, tg_id, chat, kind, summary, detail, preview, undo_of)
  values (p_who, p_tg, p_chat, p_kind, p_summary, p_detail, p_preview, p_undo_of) returning id;
$$;

create or replace function public.bot_change_set_msg(p_id bigint, p_msg int)
returns void language sql security definer set search_path = public as $$
  update public.bot_changes set msg = p_msg where id = p_id;
$$;

-- [실행] 누름: ok일 때만 previewed → running(한 문장이라 동시에 눌러도 하나만 ok). 10분 지난 것은 expired로 바꾸고 expired.
create or replace function public.bot_change_take(p_id bigint, p_tg text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  c public.bot_changes;
begin
  select * into c from public.bot_changes where id = p_id;
  if not found then return jsonb_build_object('status', 'gone'); end if;
  if c.tg_id is distinct from p_tg or not coalesce((public.bot_user_by_tg(p_tg)->>'full_control')::boolean, false) then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if c.status = 'expired' then return jsonb_build_object('status', 'expired'); end if;
  if c.status = 'previewed' and c.created_at <= now() - interval '10 minutes' then
    update public.bot_changes set status = 'expired' where id = p_id and status = 'previewed';
    return jsonb_build_object('status', 'expired');
  end if;
  update public.bot_changes set status = 'running'
   where id = p_id and status = 'previewed' and created_at > now() - interval '10 minutes'
   returning * into c;
  if not found then return jsonb_build_object('status', 'gone'); end if;
  return jsonb_build_object('status', 'ok', 'change', to_jsonb(c));
end;
$$;

-- [취소] 누름: 본인의 previewed만 cancelled로
create or replace function public.bot_change_cancel(p_id bigint, p_tg text)
returns boolean language sql security definer set search_path = public as $$
  with u as (update public.bot_changes set status = 'cancelled'
              where id = p_id and tg_id = p_tg and status = 'previewed' returning 1)
  select exists (select 1 from u);
$$;

create or replace function public.bot_change_finish(p_id bigint, p_status text, p_result text)
returns void language sql security definer set search_path = public as $$
  update public.bot_changes set status = p_status, result = p_result, executed_at = now() where id = p_id;
$$;

create or replace function public.bot_change_get(p_id bigint)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('change', to_jsonb(c),
           'rows', coalesce((select jsonb_agg(to_jsonb(r) order by r.seq) from public.bot_change_rows r where r.change_id = c.id), '[]'::jsonb))
    from public.bot_changes c where c.id = p_id;
$$;

create or replace function public.bot_changes_cleanup()
returns int language sql security definer set search_path = public as $$
  with d as (delete from public.bot_changes where created_at < now() - interval '30 days' returning 1)
  select count(*)::int from d;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_user_by_tg(text)', 'bot_change_create(text,text,bigint,text,text,jsonb,jsonb,bigint)', 'bot_change_set_msg(bigint,int)',
                           'bot_change_take(bigint,text)', 'bot_change_cancel(bigint,text)', 'bot_change_finish(bigint,text,text)',
                           'bot_change_get(bigint)', 'bot_changes_cleanup()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

-- 하루 한 번(매일 03:30 UTC) 30일 지난 기록 청소. pg_cron 없는 곳(테스트)은 건너뛴다.
do $outer$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    raise notice 'pg_cron 없음 — bot_changes_cleanup cron 건너뜀';
    return;
  end if;
  create extension if not exists pg_cron;
  perform cron.unschedule(jobname) from cron.job where jobname = 'bot_changes_cleanup';
  perform cron.schedule('bot_changes_cleanup', '30 3 * * *', 'select public.bot_changes_cleanup()');
end
$outer$;

select public.ai_reader_grant_all();
