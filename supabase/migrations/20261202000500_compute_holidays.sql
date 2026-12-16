-- 178차(사용자 2026-12-02 「주말은 카운터 하면 안되고」 → 자동 완료일): 계산 러너(service key)가 휴무 설정을 읽는다 — 자동 완료일이
-- 휴무일이면 앞 근무일로(engine/compute_city.py workday_on_or_before). 값 모양은 holidays_value()와 같다({weekly, dates}).
-- 되돌리기: drop function public.compute_holidays();
create or replace function public.compute_holidays()
returns jsonb language sql stable security definer set search_path = public
as $$ select public.holidays_value() $$;
revoke all on function public.compute_holidays() from public, anon, authenticated;
grant execute on function public.compute_holidays() to service_role;
