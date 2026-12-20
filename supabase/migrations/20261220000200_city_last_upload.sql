-- 12-20 사용자 「100%라도 db 올라오면 새로운 날짜 보여줘」: 진행률 100% 도시의 제출 줄은 마지막 조사한 날(daily)에 멈췄다 →
-- 그 뒤에 영상조사DB만 올린 날(daily에 안 잡힘)이 안 보였다. city_day에 last_upload = 그 도시에 DB가 올라온 마지막 날(p_day 이하)을 더한다.
--   영상조사DB: video_uploads.city_id = 이 도시 · 조사DB: 완료 제출 + 그날 upload_city = 이 도시.
-- ponytail: 도시 없는 옛 영상 기록은 안 센다 — 오늘 것은 웹이 그날 제출 줄(video_done·submissions)로 따로 본다.
-- 본문은 20261217001500 city_day 그대로 + 'last_upload' 한 칸.
create or replace function public.city_day(p_city bigint, p_day date)
returns jsonb language sql stable security definer set search_path = public as $$
  with roster as (select name, kind from public.city_members where city_id = p_city),
  people as (
    select u.name,
      coalesce(
        (select uc.city_id from public.upload_city as uc where uc.name = u.name and uc.day = p_day),
        (select m.city_id from public.city_members as m where m.name = u.name and m.kind = 'field' order by m.id limit 1),
        (select uc.city_id from public.upload_city as uc where uc.name = u.name and uc.day < p_day order by uc.day desc limit 1)) as home,
      exists (select 1 from public.upload_city as uc where uc.name = u.name and uc.day = p_day and uc.city_id = p_city) as here_today
    from public.users as u where u.active and u.is_surveyor and not u.hidden),
  shown as (
    select p.name from people as p
    where p.here_today
       or (exists (select 1 from roster where kind = 'field') and p.name in (select name from roster where kind = 'field'))
       or (not exists (select 1 from roster where kind = 'field') and (p.home = p_city or p.home is null))
  )
  select jsonb_build_object(
    'surveyors', coalesce((select jsonb_agg(name order by name collate "C") from shown), '[]'::jsonb),
    'video_done', coalesce((select jsonb_agg(v.name order by v.name collate "C") from public.video_uploads as v
      where v.day = p_day and (v.city_id = p_city or (v.city_id is null and (
        v.name in (select name from roster) or v.name in (select name from shown)
        or (not exists (select 1 from roster)
            and not exists (select 1 from public.upload_city as uc where uc.name = v.name and uc.day <= p_day and uc.city_id <> p_city)))))), '[]'::jsonb),
    'last_upload', greatest(
      (select max(v.day) from public.video_uploads as v where v.city_id = p_city and v.day <= p_day),
      (select max(s.day) from public.submissions as s
         join public.upload_city as uc on uc.name = s.name and uc.day = s.day
       where uc.city_id = p_city and s.state = '완료' and s.day <= p_day)));
$$;

revoke all on function public.city_day(bigint, date) from public, anon, authenticated;
grant execute on function public.city_day(bigint, date) to service_role;
