-- login 연속 실패 기록. 중개 함수만 서비스 키로 쓴다: 표는 RLS를 켜고 정책을 두지 않아 anon·authenticated 키로는
-- 아무것도 못 하고, RLS가 막지 못하는 RPC는 아래에서 실행 권한을 서비스 키에만 남긴다.
create table public.login_failures (
  name text primary key,
  fails int not null default 0,
  locked_until timestamptz,
  lock_count int not null default 0
);
alter table public.login_failures enable row level security;

-- PIN 확인 전에 시도 1회를 원자적으로 센다(행 잠금이라 동시 오답도 하나씩 센다). 잠겨 있으면 allowed=false.
-- 5회째에 잠그되 그 5회째 시도 자체는 확인한다. 잠금 시간은 잠긴 횟수만큼 늘어난다: 15분 → 1시간 → 6시간 → 24시간.
create function public.login_charge(p_name text, p_now timestamptz)
returns table (allowed boolean, locked_until timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.login_failures;
begin
  insert into public.login_failures (name) values (p_name) on conflict (name) do nothing;
  select * into r from public.login_failures as f where f.name = p_name for update;

  if r.locked_until > p_now then
    return query select false, r.locked_until;
    return;
  end if;

  r.fails := r.fails + 1;
  if r.fails >= 5 then
    r.fails := 0;
    r.lock_count := r.lock_count + 1;
    r.locked_until := p_now + case r.lock_count
      when 1 then interval '15 minutes'
      when 2 then interval '1 hour'
      when 3 then interval '6 hours'
      else interval '24 hours'
    end;
  end if;

  update public.login_failures as f
     set fails = r.fails, lock_count = r.lock_count, locked_until = r.locked_until
   where f.name = p_name;
  return query select true, r.locked_until;
end;
$$;

-- 로그인 성공: 실패 횟수와 잠금을 푼다. lock_count는 남긴다.
-- ponytail: lock_count는 저절로 줄지 않는다 — 필요하면 관리자가 SQL로 0으로 되돌린다.
create function public.login_reset(p_name text)
returns void
language sql
security definer
set search_path = public
as $$
  update public.login_failures set fails = 0, locked_until = null where name = p_name;
$$;

revoke all on function public.login_charge(text, timestamptz) from public, anon, authenticated;
revoke all on function public.login_reset(text) from public, anon, authenticated;
grant execute on function public.login_charge(text, timestamptz) to service_role;
grant execute on function public.login_reset(text) to service_role;
