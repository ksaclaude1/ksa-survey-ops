-- Plan 4 T6 리뷰 I1: 러너가 읽는 것도 service_role 전용 RPC로 — RLS 켜진 표·뷰를 PostgREST GET으로 읽으면 권한이 바뀌었을 때
-- 정책 0개 표가 조용히 []를 돌려줘 replay·시트 기록이 경고 없이 빠질 수 있다.

-- replay-forward 대상: after < day <= until 중 끝난 실행(ok 또는 failed — 도시 하나가 실패한 날도 성공 도시는 기록됐다)이 있는 날.
create function public.compute_ok_days(p_after date, p_until date)
returns date[]
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(array_agg(d order by d), '{}')
    from (select distinct r.day as d from public.compute_runs as r
           where r.status in ('ok', 'failed') and r.day > p_after and r.day <= p_until) as x;
$$;

-- kind = 골목/메인(시트는 골목 행만). 계산 기록 뒤 보이는 값(v_boundaries — 사람·자동 중 이긴 상태·날짜) — 시트 기록용.
create function public.compute_city_boundaries(p_city bigint)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'bid', b.bid, 'kind', b.kind, 'assignee', b.assignee, 'length_m', b.length_m, 'status', b.status,
           'start_date', b.start_date, 'end_date', b.end_date) order by b.bid collate "C"), '[]'::jsonb)
    from public.v_boundaries as b where b.city_id = p_city;
$$;

revoke all on function public.compute_ok_days(date, date) from public, anon, authenticated;
revoke all on function public.compute_city_boundaries(bigint) from public, anon, authenticated;
grant execute on function public.compute_ok_days(date, date) to service_role;
grant execute on function public.compute_city_boundaries(bigint) to service_role;
