-- 12-10 사용자 「rk1,2,3,4를 한번에 합쳐서 나가게」: GET /daily_totals(웹훅 compute.finished의 daily_totals 포함) 행에
-- rk1234_done_km = main_done_km(RK1·2·3 메인도로) + alley_rk4_done_km(RK4). 실적이 null(오늘 뒤·범위 밖)이면 null.
-- 본문(20261111009900)은 그대로 두고 이름만 _v1로 바꿔 감싼다 — api_daily_totals·api_compute_finished는 이름으로 부르니 새 것을 쓴다.
alter function public.api_daily_totals_rows(bigint, date, date) rename to api_daily_totals_rows_v1;

create function public.api_daily_totals_rows(p_city bigint, p_from date, p_to date)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(e || jsonb_build_object('rk1234_done_km',
           (e ->> 'main_done_km')::numeric + (e ->> 'alley_rk4_done_km')::numeric) order by o), '[]'::jsonb)
    from jsonb_array_elements(public.api_daily_totals_rows_v1(p_city, p_from, p_to)) with ordinality as x(e, o)
$$;

revoke all on function public.api_daily_totals_rows(bigint, date, date) from public, anon, authenticated;
grant execute on function public.api_daily_totals_rows(bigint, date, date) to service_role;
