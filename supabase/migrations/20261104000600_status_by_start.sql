-- 시작일이 오늘(리야드) 이하이면 진행예정 → 진행중 (사용자 요청 2026-11-04: "시작일 넣고 시작일이 되면 진행중으로").
-- 지금까지는 status_auto(조사 결과 rst 반영)만 진행중을 만들었다. 저장값(status_auto)은 그대로 두고 보기에서만 올린다 —
-- 시작일을 지우거나 미래로 옮기면 다시 진행예정으로 돌아가야 하므로.
-- 열 목록·순서는 20261104000300_main_road.sql의 v_boundaries와 같다(create or replace view 조건).
create or replace view public.v_boundaries as
select
  b.*,
  case
    when b.manual_done then '완료'
    when b.status_auto = '진행예정'
         and coalesce(b.start_manual, b.start_auto) <= (now() at time zone 'Asia/Riyadh')::date then '진행중'
    else b.status_auto
  end as status,
  coalesce(b.start_manual, b.start_auto) as start_date,
  case when b.start_manual is not null then '수정됨' else b.start_flag end as start_kind,
  coalesce(b.end_manual, b.end_auto) as end_date,
  case when b.end_manual is not null then '수정됨' else b.end_flag end as end_kind
from public.boundaries as b;

revoke all on public.v_boundaries from public, anon, authenticated;
