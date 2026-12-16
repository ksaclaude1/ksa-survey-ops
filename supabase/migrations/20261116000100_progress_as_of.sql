-- 101차(사용자 2026-11-16 「오늘 제출을 날짜 변경해서 이전 현황도 볼 수 있게 … 조사자별 진행현황에서 날짜를 바꾸면 아래 표도 진행률이
-- 해당 날짜 기준 누적진행률로 바껴야 되는데 최종으로만 유지되고 있어」).
--
-- 1) boundary_days: 계산(ci.compute)이 도시·날짜를 기록한 뒤 그날 바운더리 상태·완료 연장을 찍어 둔다(같은 날 다시 계산하면 덮음).
--    replay-forward는 날짜 순으로 돌므로 그 날 run이 끝난 때의 boundaries = 그 날 기준 값.
-- 2) app_progress_as_of: 그 날 기준 바운더리별 완료 연장.
--    완료일(eff_end)이 그 날 이하인 완료 = 연장 전부 · 아니면 그 날 이하 마지막 찍은 값(찍은 날엔 완료였는데 완료일이 그 날 뒤 = 뒤에
--    사람이 완료한 잠긴 바운더리 → 0) · 찍은 값이 없으면 0. 시트로만 쓰는 도시(리야드)는 계산이 없어 완료일로만 센다.
-- 3) app_submissions_for: 그 날 제출(완료·없음)과 계획 없음 — 오늘 제출 줄의 날짜 바꾸기.
-- Codex 101 P2: 바운더리 이름 바꾸기(app_boundary_rename = bid를 그 자리에서 바꿈)·지우기(boundary_purge)를 FK로 따라간다.
create table public.boundary_days (
  city_id bigint,
  day date,
  bid text,
  status text not null,
  done_m double precision not null check (done_m >= 0),
  primary key (city_id, day, bid),
  foreign key (city_id, bid) references public.boundaries (city_id, bid) on update cascade on delete cascade
);
alter table public.boundary_days enable row level security;
revoke all on public.boundary_days from public, anon, authenticated;

create function public.compute_snapshot_day(p_city bigint, p_day date, p_bids text[] default null)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
begin
  if p_city is null or p_day is null then
    raise exception 'bad_request';
  end if;
  -- Codex 101 P1: 그 날 뒤에 완료된(완료일 > 그 날) 바운더리는 지금 값이 그 날 값이 아니다(완료 뒤 잠김) — 지난 날을 다시 계산해도
  -- 그 날 찍어 둔 값을 덮지 않는다. P2: 보이는 완료 연장 = done_m_shown(사람이 고른 미완료 상태면 RK4 몫만).
  -- Codex 101 2차 P1: 찍는 바운더리 = 그 날 계산이 실제로 기록한 것(p_bids, 러너가 넘김; null = 전부 — 테스트용). 그 날 손 안 댄 바운더리는
  -- 지금 값이 뒤 날 것일 수 있어(지난 날 다시 계산) 안 찍는다 — 화면은 그 날 이하 마지막 찍은 값을 이어 쓴다. 완료일 없는 완료(시트 가져오기)는
  -- 날짜로 못 세므로 찍는다. P2: 완료일 비교는 null-safe(완료일 모르는 완료는 빼지 않음).
  insert into public.boundary_days (city_id, day, bid, status, done_m)
  select b.city_id, p_day, b.bid, public.eff_status(b),
         case when public.eff_status(b) = '완료' then coalesce(b.length_m, 0)
              else greatest(0, least(coalesce(public.done_m_shown(b), 0), coalesce(b.length_m, 0))) end
    from public.boundaries as b
   where b.city_id = p_city
     and (p_bids is null or b.bid = any (p_bids) or (public.eff_status(b) = '완료' and public.eff_end(b) is null))
     and not (public.eff_status(b) = '완료' and coalesce(public.eff_end(b) > p_day, false))
  on conflict (city_id, day, bid) do update set status = excluded.status, done_m = excluded.done_m;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

create function public.app_progress_as_of(p_actor text, p_city bigint, p_day date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  if p_city is null or p_day is null then
    raise exception 'bad_request';
  end if;
  return jsonb_build_object('day', p_day, 'done', coalesce((
    select jsonb_agg(jsonb_build_object('bid', b.bid, 'done_m',
             case when public.eff_status(b) = '완료' and public.eff_end(b) <= p_day then coalesce(b.length_m, 0)
                  when s.bid is null then 0
                  when s.status = '완료' and public.eff_end(b) > p_day then 0
                  else least(s.done_m, coalesce(b.length_m, 0)) end) order by b.bid)
      from public.boundaries as b
      left join lateral (select d.bid, d.status, d.done_m from public.boundary_days as d
                          where d.city_id = b.city_id and d.bid = b.bid and d.day <= p_day
                          order by d.day desc limit 1) as s on true
     where b.city_id = p_city), '[]'::jsonb));
end;
$$;

create function public.app_submissions_for(p_actor text, p_day date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor);
  if p_day is null then
    raise exception 'bad_request';
  end if;
  return jsonb_build_object(
    'day', p_day,
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_day
          and not exists (select 1 from public.users as h where h.name = s.name and h.hidden)),
      '[]'::jsonb),
    'no_plan', public.app_no_plan(p_actor, p_day));
end;
$$;

revoke all on function public.compute_snapshot_day(bigint, date, text[]) from public, anon, authenticated;
revoke all on function public.app_progress_as_of(text, bigint, date) from public, anon, authenticated;
revoke all on function public.app_submissions_for(text, date) from public, anon, authenticated;
grant execute on function public.compute_snapshot_day(bigint, date, text[]) to service_role;
grant execute on function public.app_progress_as_of(text, bigint, date) to service_role;
grant execute on function public.app_submissions_for(text, date) to service_role;
