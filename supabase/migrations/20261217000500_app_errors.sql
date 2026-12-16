-- 12-17(사용자 「도저히 해결이 안될 것 같은 건 예외 처리 하고, 사람이 직접 할 수 있게 친절한 알림 + 로그에 저장해서 내가 확인할 수 있게,
-- 텔레그램으로 보내줘도 돼」): 업로더·실행기·러너·웹·서버가 스스로 못 푸는 문제를 한곳에 남기고, 관리자 텔레그램(1:1)으로 알린다.
-- 같은 곳·같은 글이 30분 안에 또 오면 새 줄·새 알림 대신 횟수만 올린다(알림 폭탄 방지). 보기 = 웹 [설정] 「문제 기록」(app_errors_get).
create table if not exists public.app_errors (
  id bigserial primary key,
  source text not null,              -- 업로더 · 실행기 · 러너 · 웹 · 서버
  who text not null default '',      -- 계정 이름 또는 PC 이름
  place text not null,               -- 무엇을 하다가(예: 'ETC 받기')
  message text not null,             -- 무슨 일 + 사람이 할 일
  detail text not null default '',   -- 오류 종류·상태(경로·토큰은 보내는 쪽이 가린다)
  count int not null default 1,
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  resolved boolean not null default false
);
create index if not exists app_errors_recent on public.app_errors (last_at desc);
alter table public.app_errors enable row level security;
revoke all on public.app_errors from public, anon, authenticated;

create or replace function public.app_error_report(p_source text, p_who text, p_place text, p_message text, p_detail text)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  v_src text := left(coalesce(nullif(trim(p_source), ''), '?'), 40);
  v_who text := left(coalesce(p_who, ''), 80);
  v_plc text := left(coalesce(nullif(trim(p_place), ''), '?'), 120);
  v_msg text := left(coalesce(nullif(trim(p_message), ''), '?'), 1000);
  v_det text := left(coalesce(p_detail, ''), 2000);
  v_id bigint;
begin
  -- 같은 문제(출처·누구·어디·글)가 30분 안에 또: 횟수만
  update public.app_errors e set count = e.count + 1, last_at = now(), detail = v_det
   where e.id = (select x.id from public.app_errors x
                  where x.source = v_src and x.who = v_who and x.place = v_plc and x.message = v_msg and not x.resolved
                    and x.last_at > now() - interval '30 minutes'
                  order by x.id desc limit 1)
  returning e.id into v_id;
  if v_id is not null then return v_id; end if;
  insert into public.app_errors (source, who, place, message, detail) values (v_src, v_who, v_plc, v_msg, v_det) returning id into v_id;
  insert into public.bot_outbox (chat, text)
  select b.tg_id::bigint,
         left(format(E'⚠️ 확인이 필요합니다 (%s%s)\n[%s] %s%s\n기록 #%s · 웹 [설정] 「문제 기록」',
                     v_src, case when v_who <> '' then ' · ' || v_who else '' end, v_plc, v_msg,
                     case when v_det <> '' then E'\n(' || v_det || ')' else '' end, v_id), 3500)
    from public.bot_users b join public.users u on u.name = b.name
   where b.enabled and u.active and u.is_admin;
  delete from public.app_errors where last_at < now() - interval '90 days'; -- 90일 넘은 기록 정리
  return v_id;
end;
$$;

-- 웹 [설정] 「문제 기록」 — 관리자만. 최근 200개(안 푼 것 먼저)
create or replace function public.app_errors_get(p_actor text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return coalesce((select jsonb_agg(to_jsonb(e) order by e.resolved, e.last_at desc)
                     from (select * from public.app_errors order by resolved, last_at desc limit 200) e), '[]'::jsonb);
end;
$$;

-- 풀었음 표시(관리자)
create or replace function public.app_errors_resolve(p_actor text, p_id bigint)
returns void language plpgsql security definer set search_path = public as $$
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  update public.app_errors set resolved = true where id = p_id;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['app_error_report(text,text,text,text,text)', 'app_errors_get(text)', 'app_errors_resolve(text,bigint)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
