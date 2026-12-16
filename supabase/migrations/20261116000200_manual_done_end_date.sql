-- 101차-2(사용자 2026-11-16 「15일은 조사 안했는데 왜 217.77 km가 나오는 거야?」 → 「입력한 완료일에 넣기」):
-- 사람이 완료일(조사완료일 칸)을 넣어 완료한 바운더리의 '사람 완료일'은 넣은 날(end_manual_at)이 아니라 넣은 완료일(end_manual)이다.
-- 예: 11-15에 M-3 완료일 11-14를 넣으면 남은 링크 'done' 실적이 11-15가 아니라 11-14로 간다(늦은 완료 따라잡기가 11-14를 다시 계산).
-- 넣은 날보다 뒤 날짜(미래)를 넣었으면 넣은 날까지만. 상태 「완료」 고르기 길(manual_done_on)은 그대로.
create or replace function public.manual_done_day(b public.boundaries) returns date
language sql stable
as $$ select case when public.eff_status(b) <> '완료' then null
                  when public.status_manual_wins(b) and b.status_manual = '완료' then
                    case when b.manual_done_on is not null and b.manual_done_on_at = b.status_manual_at then b.manual_done_on
                         else (b.status_manual_at at time zone 'Asia/Riyadh')::date end
                  when b.end_manual is not null and public.end_manual_wins(b)
                    then least(b.end_manual, (b.end_manual_at at time zone 'Asia/Riyadh')::date)
             end $$;
