-- 106차(사용자 2026-11-24 「시트로 밀어넣는 건 시트 값 사용되게 해줘」): [시트 가져오기]로 들어온 일일 거리(source '시트',
-- 계기판 기준)는 계산(source '자동', GPS 주행거리)이 덮지 않는다. compute_record는 그날 '자동' 줄만 지우고 upsert하므로
-- 같은 (도시, 날짜, 조사자)에 '시트' 줄이 있으면 그 update만 막으면 된다(시트 → 시트 갱신·이름 바꾸기 등 다른 update는 그대로).

create or replace function public.daily_km_sheet_wins()
returns trigger
language plpgsql
as $$
begin
  if old.source = '시트' and new.source = '자동' then
    return null; -- 이 행 update 건너뜀(시트 값 유지)
  end if;
  return new;
end;
$$;

create trigger daily_km_sheet_wins
  before update on public.daily_km
  for each row execute function public.daily_km_sheet_wins();

-- 매일 계산이 기존 시트에 그날 km를 쓸 때 시트 값을 쓰도록 — 그 도시·그날 '시트' 줄 {조사자: km}.
create or replace function public.compute_sheet_km(p_city bigint, p_day date)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_object_agg(name, km), '{}'::jsonb)
    from daily_km where city_id = p_city and day = p_day and source = '시트';
$$;

revoke all on function public.compute_sheet_km(bigint, date) from public, anon, authenticated;
grant execute on function public.compute_sheet_km(bigint, date) to service_role;
