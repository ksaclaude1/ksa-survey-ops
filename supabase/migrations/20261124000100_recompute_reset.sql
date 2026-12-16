-- 106차(사용자 2026-11-24 「멈춘 거랑 에러 때문에 첫날부터 제대로 계산이 안 되고… 데이터랑 엑셀 시트를 한 번에 밀어 넣을 거야.
-- 날짜별로 처음부터 다 계산되어야 돼」, 대상 = 제다만).
-- 순서: [시트 가져오기](사람 값) → 이 함수(계산 결과·자동 값만 백업 뒤 비움) → ci.compute --recompute-city가 첫날부터 하루씩.
-- 사람 값(status_manual·start/end_manual·manual_done·manual_done_on·사람 field_done)은 남긴다 — 리뷰 106 H1: 비우고 다시 계산한 뒤
-- 시트로 넣으면 7일 지난 사람 완료일의 'done' 실적이 영영 안 잡힌다(catch_up_late는 7일 창만). 다시 계산 동안 있어야 그날 몫으로 센다.
-- 남기는 것: 위 사람 값 + 폴리곤·링크·연장·담당·메모·주차·영상 기록, daily_km 시트 줄, 제출·업로드 기록, compute_runs(이력).
-- 되살리기: recompute_backup(at, tbl, row) — jsonb_populate_record로 그 시각 행을 다시 넣는다.

create table public.recompute_backup (
  at timestamptz not null,
  city_id bigint not null,
  tbl text not null,
  row jsonb not null
);
revoke all on public.recompute_backup from public, anon, authenticated;

create or replace function public.admin_recompute_reset(p_city bigint, p_first date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_at timestamptz := now();
  v_mark text := (p_first - 1)::text;
  v_n jsonb;
  v_k bigint;
begin
  if p_first is null or not exists (select 1 from cities where id = p_city) then
    raise exception 'bad_request';
  end if;

  insert into recompute_backup select v_at, p_city, 'boundaries', to_jsonb(b) from boundaries b where b.city_id = p_city;
  insert into recompute_backup select v_at, p_city, 'counted_links', to_jsonb(x) from counted_links x where x.city_id = p_city;
  insert into recompute_backup select v_at, p_city, 'daily_done', to_jsonb(x) from daily_done x where x.city_id = p_city;
  insert into recompute_backup select v_at, p_city, 'daily_km', to_jsonb(x) from daily_km x where x.city_id = p_city;
  insert into recompute_backup select v_at, p_city, 'boundary_days', to_jsonb(x) from boundary_days x where x.city_id = p_city;
  insert into recompute_backup select v_at, p_city, 'settings', to_jsonb(s) from settings s where s.key in ('alley_rule_v2', 'alley_rule_v3');

  delete from counted_links where city_id = p_city;
  get diagnostics v_k = row_count;
  v_n := jsonb_build_object('counted_links', v_k);
  delete from daily_done where city_id = p_city;
  get diagnostics v_k = row_count;
  v_n := v_n || jsonb_build_object('daily_done', v_k);
  delete from daily_km where city_id = p_city and source = '자동';
  get diagnostics v_k = row_count;
  v_n := v_n || jsonb_build_object('daily_km_auto', v_k);
  delete from boundary_days where city_id = p_city;
  get diagnostics v_k = row_count;
  v_n := v_n || jsonb_build_object('boundary_days', v_k);

  update boundaries set
    status_auto = '진행예정', status_auto_at = null,
    done_m = 0, done_m_at = null, done_rk4_m = 0, done_auto_day = null, manual_rk4_day = null, rk4_total_m = null,
    start_auto = null, start_auto_at = null, start_flag = null,
    end_auto = null, end_auto_at = null, end_flag = null,
    done_filled_start = false, done_filled_end = false
  where city_id = p_city;
  -- 계산이 켠 현장 완료만(사람이 켠 것·시트가 켠 것은 남김)
  update boundaries set field_done = false, field_done_at = null, field_done_by = null
   where city_id = p_city and field_done_by = '자동';

  -- 골목 규칙 첫 실행 표시를 첫날 전날로 — 그대로면 첫날~옛 표시일이 'migrate'(실적 없이 상태만)로 계산된다. 행이 없으면 만든다(리뷰 L4).
  insert into settings (key, value)
  select k, jsonb_build_object(p_city::text, v_mark) from unnest(array['alley_rule_v2', 'alley_rule_v3']) k
  on conflict (key) do update set value = coalesce(settings.value, '{}'::jsonb) || excluded.value;
  update cities set last_processed_day = null where id = p_city;

  return v_n || jsonb_build_object('backup_at', v_at, 'boundaries',
    (select count(*) from boundaries where city_id = p_city), 'mark', v_mark);
end;
$$;

revoke all on function public.admin_recompute_reset(bigint, date) from public, anon, authenticated;
grant execute on function public.admin_recompute_reset(bigint, date) to service_role;
