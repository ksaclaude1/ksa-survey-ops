-- 12-17(사용자 「멈춘 계산 run 486 고쳐줘」): run 486은 러너가 계산을 마쳤는데 Supabase 앞단(Cloudflare)이 521을 내
-- 결과 기록(compute_run_finish)도, 실패 정리(--abort)도 못 적어 'running'으로 남았다(서버 청소는 6시간 뒤에야 닫는다).
-- 러너 쪽은 5xx 전부 다시 하게 고쳤고(ci/supa.py RETRY_CODES), 여기서는 서버 안전장치:
-- 계산 러너는 한 번에 하나만 돈다(.github/workflows/compute.yml concurrency group 'compute', 한 러너 안에서도 run을 차례로 하나씩) —
-- 그러니 새 계산이 'running'이 되는 순간 아직 'running'인 다른 계산은 러너가 이미 끝난 것이다 → 실패로 닫는다(관리자 알림 없음 —
-- 바로 뒤 계산이 같은 날을 다시 계산하고 있으니).
create or replace function public.compute_runs_started() returns trigger language plpgsql as $$
begin
  if new.status = 'running' and old.status is distinct from 'running' then
    new.started_at := now();
    update public.compute_runs
       set status = 'failed', finished_at = now(),
           error = format('계산 러너가 결과를 적지 못하고 끝났습니다(서버 잠깐 오류 등) — 뒤 계산 run %s가 이어서 계산했습니다', new.id)
     where status = 'running' and id <> new.id;
  end if;
  return new;
end;
$$;

-- 20261217000900 올리기 끝 알림: 위처럼 뒤 계산에 밀려 닫힌 계산의 '실패'는 알리지 않는다(뒤 계산이 끝날 때 알림이 간다)
create or replace function public.compute_runs_upload_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  j public.pc_jobs;
begin
  if new.status is not distinct from old.status or new.status not in ('ok', 'failed', 'skipped') then return new; end if;
  if new.status = 'failed' and exists (select 1 from public.compute_runs c where c.day = new.day and c.id <> new.id
                                          and c.requested_at > new.requested_at and c.status <> 'failed') then
    return new;
  end if;
  for j in select * from public.pc_jobs
            where kind = 'upload' and await_compute and day = new.day and started_at <= new.requested_at loop
    perform public.pc_upload_finish_notify(j, new);
  end loop;
  return new;
end;
$$;

-- 지금 남아 있는 것(run 486): 뒤에 시작한 계산이 있는 'running'은 이미 끝난 러너 몫
update public.compute_runs r
   set status = 'failed', finished_at = now(),
       error = '계산 러너가 결과를 적지 못하고 끝났습니다(서버 잠깐 오류 521) — 뒤 계산이 이어서 계산했습니다'
 where r.status = 'running'
   and exists (select 1 from public.compute_runs n where n.id <> r.id and n.started_at > r.started_at);
