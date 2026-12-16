-- 12-09 사고: GitHub cron(18:00)이 몇 시간 늦게 다음 날 아침에 돌면 '오늘'에 파일이 없어 그날 행을 '없음'으로 만든다(12-08 04:03Z,
-- 12-09 01:12Z). etc_merge_request는 "그날 행이 있으면 전원 검사 없이 대기"라, 그날은 올릴 때마다 한 명씩 병합됐다(12-08 seq 8).
-- 사용자 「한 명씩 병합하지 말고 처음처럼 한번에」 → '없음' 행은 병합한 적 없는 날로 본다: 전원 제출 때 한 번 병합,
-- 그 뒤(실제로 병합한 날)의 다시 올림만 다시 병합.
create or replace function public.etc_merge_request(p_day date)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_day is null then
    raise exception 'bad_request';
  end if;
  perform pg_advisory_xact_lock(hashtext('etc_merge_request'));
  if exists (select 1 from public.etc_merges where day = p_day and status <> '없음') then
    return public.etc_merge_queue(p_day, false);
  end if;
  if not public.etc_day_all_in(p_day) then
    return null;
  end if;
  return public.etc_merge_queue(p_day, false);
end;
$$;
