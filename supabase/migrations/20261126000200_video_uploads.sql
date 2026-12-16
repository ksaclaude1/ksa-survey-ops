-- 155차(사용자 11-26 「영상 조사 올렸으면 이름 옆에 영상 완료 달아줘」): 영상조사DB를 올린 (날, 이름) — Edge video_complete가 적고,
-- 대시보드·지난 날 제출(submissions_for) 응답에 video_done(이름 목록)으로 붙어 제출 줄 배지에 「영상 완료」.
create table if not exists public.video_uploads (
  day date not null,
  name text not null,
  at timestamptz not null default now(),
  primary key (day, name)
);
alter table public.video_uploads enable row level security;
revoke all on public.video_uploads from public, anon, authenticated;

create or replace function public.video_upload_record(p_day date, p_name text)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.video_uploads (day, name) values (p_day, p_name)
  on conflict (day, name) do update set at = now();
$$;

create or replace function public.video_uploads_on(p_day date)
returns text[]
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(array_agg(name order by name), '{}') from public.video_uploads where day = p_day;
$$;

revoke all on function public.video_upload_record(date, text) from public, anon, authenticated;
revoke all on function public.video_uploads_on(date) from public, anon, authenticated;
grant execute on function public.video_upload_record(date, text) to service_role;
grant execute on function public.video_uploads_on(date) to service_role;

-- 11-26 이 표가 생기기 전에 올린 영상조사DB 7명(영상 조사 데이터 일괄 업로드)
insert into public.video_uploads (day, name)
select '2026-11-26'::date, n from unnest(array['김봉근', '김택한', '맹수영', '배준호', '이광수', '정범구', '최호진']) as n
on conflict do nothing;
