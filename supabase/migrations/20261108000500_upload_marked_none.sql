-- 48차(사용자 2026-11-08 "조사 안함의 사람은 조사DB 업로드 버튼 비활성화"): 그 사람·그 날 제출 상태('완료'|'없음'|null).
-- 중개 함수가 쓴다 — sessions는 그날 '없음'이면 edit여도 409 marked_none(지난 날을 늘 edit로 보내는 옛 exe v20도 막힌다),
-- 업로더 exe 창은 day_state로 받아 [조사DB 올리기] 대신 [조사DB 수정]을 보인다(홈페이지에서 '오늘 조사 없음'을 눌러 이 PC 기록에 없을 때도).
-- 되돌리는 길은 upload_unskip 하나: exe [조사DB 수정] → 다시 올리기가 먼저 부른다(그날 '없음' 행을 지움 → 그 뒤 업로드가 끝나면 '완료').
-- 새 함수 둘뿐 — 배포된 함수·표는 그대로. 이 함수가 없을 때(Edge가 먼저 배포) Edge는 막지 않는다(orOld).
create or replace function public.upload_day_state(p_name text, p_day date)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select s.state from public.submissions as s where s.day = p_day and s.name = p_name;
$$;

revoke all on function public.upload_day_state(text, date) from public, anon, authenticated;
grant execute on function public.upload_day_state(text, date) to service_role;

-- [조사DB 수정] → 다시 올리기 직전: 그 사람 그날 '없음' 표시를 지운다('완료'는 건드리지 않는다). 지운 행 수(0|1).
create or replace function public.upload_unskip(p_name text, p_day date)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
begin
  if p_name is null or p_day is null then
    raise exception 'bad_request';
  end if;
  delete from public.submissions as s where s.day = p_day and s.name = p_name and s.state = '없음';
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function public.upload_unskip(text, date) from public, anon, authenticated;
grant execute on function public.upload_unskip(text, date) to service_role;
