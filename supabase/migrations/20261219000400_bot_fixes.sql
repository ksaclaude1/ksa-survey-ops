-- 12-19 비서 코드 고치기(설계 §6.9): bot_fixes = 코드 고치기 맡김 → GitHub 러너가 PR을 만들고 결과를 보냄 → 시험 통과면 [합치기].
-- 서비스 키 전용(RLS, grant 없음). status: queued(맡김) → reported(결과 옴, 버튼 24시간) → merging(버튼 누름) → merged/dropped,
--   결과가 없거나 실패한 것 = failed, 합치기가 막히면 reported로 되돌아가 버튼을 다시 쓴다.
-- has_migration = 바뀐 파일 경로에 supabase/migrations/가 있는지 — 러너 말이 아니라 여기서 files로 계산한다(DB 구조 변경은 컴퓨터로 합침).
create table if not exists public.bot_fixes (
  id bigserial primary key,
  change_id bigint,
  who text,
  tg_id text,
  chat bigint,
  problem text,
  run_id bigint,
  status text not null default 'queued'
    check (status in ('queued', 'reported', 'merging', 'merged', 'dropped', 'failed')),
  pr int,
  branch text,
  head_sha text,
  base_sha text,
  files jsonb,
  tests jsonb,
  summary text,
  has_migration boolean not null default false,
  msg int,
  created_at timestamptz not null default now(),
  reported_at timestamptz
);
create index if not exists bot_fixes_created_at on public.bot_fixes (created_at);
alter table public.bot_fixes enable row level security;
revoke all on public.bot_fixes from public, anon, authenticated;

create or replace function public.bot_fix_create(p_change bigint, p_who text, p_tg text, p_chat bigint, p_problem text, p_run bigint)
returns bigint language sql security definer set search_path = public as $$
  insert into public.bot_fixes (change_id, who, tg_id, chat, problem, run_id)
  values (p_change, p_who, p_tg, p_chat, p_problem, p_run) returning id;
$$;

-- 러너 결과: queued일 때만 한 번(두 번째는 null). changed → reported, 그 밖(no_change·error) → failed(눌러 볼 버튼 없음). 바뀐 행을 돌려준다.
create or replace function public.bot_fix_report(p_id bigint, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  f public.bot_fixes;
  ok boolean := p_payload->>'status' = 'changed';
  fl jsonb := case when jsonb_typeof(p_payload->'files') = 'array' then p_payload->'files' else '[]'::jsonb end;
begin
  update public.bot_fixes set
    status = case when ok then 'reported' else 'failed' end,
    pr = case when ok then (p_payload->>'pr')::int end,
    branch = case when ok then p_payload->>'branch' end,
    head_sha = case when ok then p_payload->>'head_sha' end,
    base_sha = case when ok then p_payload->>'base_sha' end,
    files = fl,
    tests = case when jsonb_typeof(p_payload->'tests') = 'array' then p_payload->'tests' else '[]'::jsonb end,
    summary = p_payload->>'summary',
    has_migration = exists (select 1 from jsonb_array_elements_text(fl) x where x like 'supabase/migrations/%'),
    reported_at = now()
   where id = p_id and status = 'queued'
   returning * into f;
  if not found then return null; end if;
  return to_jsonb(f);
end;
$$;

create or replace function public.bot_fix_set_msg(p_id bigint, p_msg int)
returns void language sql security definer set search_path = public as $$
  update public.bot_fixes set msg = p_msg where id = p_id;
$$;

-- 버튼 누름: bot_change_take와 같은 모양({status: ok|expired|gone|forbidden, change}). reported·24시간 안·같은 사람·전체 권한이면 merging으로(한 문장이라 동시에 눌러도 하나만 ok).
create or replace function public.bot_fix_take(p_id bigint, p_tg text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  f public.bot_fixes;
begin
  select * into f from public.bot_fixes where id = p_id;
  if not found then return jsonb_build_object('status', 'gone'); end if;
  if f.tg_id is distinct from p_tg or not coalesce((public.bot_user_by_tg(p_tg)->>'full_control')::boolean, false) then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if f.status = 'reported' and f.reported_at <= now() - interval '24 hours' then
    return jsonb_build_object('status', 'expired');
  end if;
  update public.bot_fixes set status = 'merging'
   where id = p_id and status = 'reported' and reported_at > now() - interval '24 hours'
   returning * into f;
  if not found then return jsonb_build_object('status', 'gone'); end if;
  return jsonb_build_object('status', 'ok', 'change', to_jsonb(f));
end;
$$;

-- merging → merged/dropped/reported(되돌려 버튼 다시)/failed(PR이 이미 닫힘), queued → failed(GitHub에 못 맡김)
create or replace function public.bot_fix_finish(p_id bigint, p_status text)
returns void language sql security definer set search_path = public as $$
  update public.bot_fixes set status = p_status
   where id = p_id
     and ((status = 'merging' and p_status in ('merged', 'dropped', 'reported', 'failed'))
       or (status = 'queued' and p_status = 'failed'));
$$;

-- 30일 지난 기록 청소에 bot_fixes(문제 글 포함)도 — 20261219000100 정의 그대로 + bot_fixes
create or replace function public.bot_changes_cleanup()
returns int language sql security definer set search_path = public as $$
  with f as (delete from public.bot_fixes where created_at < now() - interval '30 days' returning 1),
       d as (delete from public.bot_changes where created_at < now() - interval '30 days' returning 1)
  select count(*)::int from d;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_fix_create(bigint,text,text,bigint,text,bigint)', 'bot_fix_report(bigint,jsonb)', 'bot_fix_set_msg(bigint,int)',
                           'bot_fix_take(bigint,text)', 'bot_fix_finish(bigint,text)', 'bot_changes_cleanup()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

select public.ai_reader_grant_all();
select public.ai_writer_grant_all();
