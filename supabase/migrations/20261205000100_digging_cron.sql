-- 182차 통제정보 05시 받기: GitHub 예약 실행이 몇 시간씩 늦게 시작한다(12-04 05:07 예약 → 16:41, 12-05 → 13:27 리야드).
-- Supabase pg_cron이 정한 시각에 GitHub repository_dispatch 'digging_cron'을 보낸다(digging.yml이 schedule과 같이 --if-not-done).
-- GitHub 예약 cron은 그대로 둔다(둘 중 먼저 온 것이 받고 뒤는 '건너뜀').
-- 토큰은 파일에 두지 않는다: 사용자가 한 번 SQL 편집기에서
--   select vault.create_secret('<GitHub 토큰 — 함수 비밀값 GITHUB_TOKEN과 같은 것>', 'github_dispatch_token');
-- Supabase에만 있는 확장(pg_cron·pg_net·vault)이라 없는 곳(PGlite 테스트·개발 서버)에서는 아무것도 하지 않는다.

do $outer$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron')
     or not exists (select 1 from pg_available_extensions where name = 'pg_net') then
    raise notice 'pg_cron/pg_net 없음 — 통제정보 cron 건너뜀';
    return;
  end if;
  create extension if not exists pg_cron;
  create extension if not exists pg_net with schema extensions;

  create or replace function public.digging_cron_dispatch() returns void
  language plpgsql security definer set search_path = '' as $f$
  declare
    v_token text;
  begin
    select decrypted_secret into v_token from vault.decrypted_secrets where name = 'github_dispatch_token' limit 1;
    if v_token is null then
      raise warning 'vault github_dispatch_token 없음 — 통제정보 cron이 GitHub를 못 깨움';
      return;
    end if;
    perform net.http_post(
      url := 'https://api.github.com/repos/ksaclaude1/ksa-survey-ops/dispatches',
      body := jsonb_build_object('event_type', 'digging_cron'),
      headers := jsonb_build_object('Authorization', 'Bearer ' || v_token, 'Accept', 'application/vnd.github+json',
                                    'User-Agent', 'ksa-pg-cron', 'Content-Type', 'application/json'));
  end $f$;
  revoke all on function public.digging_cron_dispatch() from public, anon, authenticated;

  perform cron.unschedule(jobname) from cron.job where jobname like 'digging_%';
  -- pg_cron은 UTC: 02:07 = 리야드 05:07(원본 반출 05:00 뒤). 반출이 늦으면 다음 차례가 다시(이미 '완료'면 건너뜀).
  perform cron.schedule('digging_0507', '7 2 * * *', 'select public.digging_cron_dispatch()');
  perform cron.schedule('digging_0522', '22 2 * * *', 'select public.digging_cron_dispatch()');
  perform cron.schedule('digging_0537', '37 2 * * *', 'select public.digging_cron_dispatch()');
  perform cron.schedule('digging_0552', '52 2 * * *', 'select public.digging_cron_dispatch()');
end
$outer$;
