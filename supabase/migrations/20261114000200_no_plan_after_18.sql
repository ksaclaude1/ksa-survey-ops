-- 98차(사용자 2026-11-14 "계획 없음이라도 조사 DB가 업로드 되면 원래 대로 처리해줘. 18시까지 계획 없음이 유지 되면 그 조사자는 없는 걸로
-- 간주하고 올라온 데이터들만 사용해서 병합"): 94차 no_plan은 그날 칸이 없으면 바로 '계획 없음'(전원 제출 판정에서 뺌)이었다.
-- 이제 그날 리야드 18:00 전에는 계획 없음이어도 기다린다(올리면 다른 사람과 똑같이 셈) — 18:00이 지나도 칸이 없으면 그때부터 없는 사람.
-- 18:00이 지나면 ETC 병합 cron(리야드 18:00, etc-merge.yml)이 올라온 것만으로 합친다. compute_auto_start·etc_merge_request·
-- app_no_plan은 이 함수를 부르므로 그대로 따라온다(정의 안 바꿈).
create or replace function public.no_plan(p_name text, p_day date)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.work_schedule as w where w.name = p_name)
     and not exists (select 1 from public.work_schedule as w where w.name = p_name and w.day = p_day)
     and (now() at time zone 'Asia/Riyadh') >= p_day + time '18:00';
$$;
