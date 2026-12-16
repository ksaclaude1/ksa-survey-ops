-- Plan 4 T1: 날짜는 "마지막 행동이 최종"(spec §7) + 매일 계산용 스키마.
-- 시작일·완료일 = 수동 쪽과 자동 쪽 중 *_at이 늦은 쪽(같거나 둘 다 at이 없으면 수동 — 둘 다 없으면 예전 규칙 coalesce(manual, auto)와 같다).
-- 이긴 쪽 값이 비어 있으면 다른 쪽 값(수동을 지움 = "자동으로 되돌리기"). 자동 *_at은 계산(Task 2)이 값이 바뀔 때만 찍는다.
-- 수동 *_at은 날짜 입력·완료 처리가 채운 날짜·되돌리기가 지운 날짜(지운 것도 행동)에 찍힌다.
alter table public.boundaries
  add column if not exists start_manual_at timestamptz,
  add column if not exists end_manual_at timestamptz,
  add column if not exists start_auto_at timestamptz,
  add column if not exists end_auto_at timestamptz,
  add column if not exists done_m_at timestamptz;

alter table public.cities
  add column if not exists network_md5 text,
  add column if not exists main_calc text not null default 'rst' check (main_calc in ('rst', 'gps'));

-- "센 링크": (도시, 종류, 링크) 당 한 번, 처음 센 날.
create table public.counted_links (
  city_id bigint references public.cities on delete cascade,
  kind text check (kind in ('alley', 'main')),
  link_idx int,
  bid text,
  first_day date not null,
  name text,
  reason text check (reason in ('rst', 'gps', 'done')),
  primary key (city_id, kind, link_idx)
);
alter table public.counted_links enable row level security;
revoke all on public.counted_links from public, anon, authenticated;

create table public.compute_runs (
  id bigserial primary key,
  day date not null,
  reason text check (reason in ('all_done', 'deadline', 'manual', 'late')),
  status text check (status in ('queued', 'running', 'ok', 'failed')),
  requested_by text,
  requested_at timestamptz default now(),
  finished_at timestamptz,
  warnings jsonb default '[]',
  error text
);
alter table public.compute_runs enable row level security;
revoke all on public.compute_runs from public, anon, authenticated;

-- 운영에 이미 있는 수동 날짜는 at이 없다 — 행동 시각(완료 처리 시각, 없으면 지금)을 채워 "마지막 행동" 비교에 들어가게 한다.
-- 바뀌지 않은 자동 값(at 없음)에는 이기고, 배포 뒤 자동 값이 실제로 바뀌면(at = 그때) 진다 — spec §7 그대로.
update public.boundaries set start_manual_at = coalesce(manual_at, now())
 where start_manual is not null and start_manual_at is null;
update public.boundaries set end_manual_at = coalesce(manual_at, now())
 where end_manual is not null and end_manual_at is null;

-- "보이는 날짜" 규칙은 여기 한 곳: 수동 at >= 자동 at(둘 다 없으면 수동)이면 수동이 이긴다. 이긴 쪽이 비면 다른 쪽.
-- 뷰와 app_set_dates·app_set_manual_done의 날짜 검사가 같이 쓴다. *_kind = 보이는 값의 출처(수동 값이 보이면 '수정됨').
-- 인자만 보고 이름이 모두 public.으로 한정돼 있어 immutable·search_path 없이 둔다(뷰에서 인라인됨).
create function public.start_manual_wins(b public.boundaries) returns boolean
language sql immutable
as $$ select coalesce(b.start_manual_at, '-infinity') >= coalesce(b.start_auto_at, '-infinity') $$;

create function public.end_manual_wins(b public.boundaries) returns boolean
language sql immutable
as $$ select coalesce(b.end_manual_at, '-infinity') >= coalesce(b.end_auto_at, '-infinity') $$;

create function public.eff_start(b public.boundaries) returns date
language sql immutable
as $$ select case when public.start_manual_wins(b) then coalesce(b.start_manual, b.start_auto)
                  else coalesce(b.start_auto, b.start_manual) end $$;

create function public.eff_end(b public.boundaries) returns date
language sql immutable
as $$ select case when public.end_manual_wins(b) then coalesce(b.end_manual, b.end_auto)
                  else coalesce(b.end_auto, b.end_manual) end $$;

revoke all on function public.start_manual_wins(public.boundaries), public.end_manual_wins(public.boundaries),
  public.eff_start(public.boundaries), public.eff_end(public.boundaries) from public, anon, authenticated;

-- b.*에 새 열이 끼어 열 순서가 바뀌므로 create or replace가 안 된다 — 지우고 다시 만든다(이 뷰를 쓰는 건 plpgsql 함수뿐이라 의존성 없음).
-- 진행중 판정은 20261104000600 그대로("진행예정이고 시작일 <= 오늘"), 시작일만 보이는 시작일(eff_start)을 쓴다.
drop view public.v_boundaries;
create view public.v_boundaries as
select
  b.*,
  case
    when b.manual_done then '완료'
    when b.status_auto = '진행예정' and public.eff_start(b) <= (now() at time zone 'Asia/Riyadh')::date then '진행중'
    else b.status_auto
  end as status,
  public.eff_start(b) as start_date,
  case when b.start_manual is not null and (public.start_manual_wins(b) or b.start_auto is null) then '수정됨' else b.start_flag end as start_kind,
  public.eff_end(b) as end_date,
  case when b.end_manual is not null and (public.end_manual_wins(b) or b.end_auto is null) then '수정됨' else b.end_flag end as end_kind
from public.boundaries as b;

revoke all on public.v_boundaries from public, anon, authenticated;

-- 아래 두 함수 = 20261104000800 본문 + 바꾸는 날짜의 *_manual_at = now() + 날짜 검사는 보이는 값(eff_start/eff_end).
-- 권한은 create or replace라 그대로.
create or replace function public.app_set_manual_done(p_actor text, p_city bigint, p_bid text, p_done boolean, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
  v_fill_start boolean;
  v_fill_end boolean;
begin
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee = p_actor) then
    raise exception 'forbidden';
  end if;

  if p_done then
    if v_row.manual_done then
      return public.app_boundary_row(p_city, p_bid); -- 이미 완료 — 채움 표시를 덮어쓰지 않는다
    end if;
    if public.eff_end(v_row) is null and public.eff_start(v_row) > p_today then
      raise exception 'bad_request';
    end if;
    v_fill_end := public.eff_end(v_row) is null;
    v_fill_start := public.eff_start(v_row) is null
                    and coalesce(public.eff_end(v_row), p_today) >= p_today; -- 완료일보다 뒤인 시작일은 안 만든다
    update public.boundaries
       set manual_done = true,
           manual_by = p_actor,
           manual_at = now(),
           end_manual = case when v_fill_end then p_today else end_manual end,
           start_manual = case when v_fill_start then p_today else start_manual end,
           done_filled_end = v_fill_end,
           done_filled_start = v_fill_start,
           end_manual_at = case when v_fill_end then now() else end_manual_at end,
           start_manual_at = case when v_fill_start then now() else start_manual_at end
     where city_id = p_city and bid = p_bid;
  else
    update public.boundaries
       set manual_done = false,
           end_manual = case when done_filled_end then null else end_manual end,
           start_manual = case when done_filled_start then null else start_manual end,
           end_manual_at = case when done_filled_end then now() else end_manual_at end,
           start_manual_at = case when done_filled_start then now() else start_manual_at end,
           done_filled_end = false,
           done_filled_start = false
     where city_id = p_city and bid = p_bid;
  end if;

  return public.app_boundary_row(p_city, p_bid);
end;
$$;

create or replace function public.app_set_dates(p_actor text, p_city bigint, p_bid text, p_which text, p_date date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
  v_new_start date;
  v_new_end date;
  v_new public.boundaries;
begin
  if p_which not in ('start', 'end') then
    raise exception 'bad_request';
  end if;

  -- for update로 행을 잠근다: 이 아래에서 건드리지 않는 쪽 컬럼(start_manual/end_manual)을 이 스냅샷 값으로
  -- 그대로 써 넣으므로, 잠그지 않으면 동시에 다른 쪽 날짜를 바꾸는 호출의 결과를 덮어써 잃어버릴 수 있다.
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee = p_actor) then
    raise exception 'forbidden';
  end if;

  v_new_start := case when p_which = 'start' then p_date else v_row.start_manual end;
  v_new_end := case when p_which = 'end' then p_date else v_row.end_manual end;
  if p_which = 'end' and p_date is not null and v_row.done_filled_start and v_row.start_manual > p_date then
    v_new_start := p_date;
  end if;
  -- 바꾼 뒤의 행으로 보이는 시작일·완료일을 검사한다(뷰와 같은 규칙).
  v_new := v_row;
  v_new.start_manual := v_new_start;
  v_new.end_manual := v_new_end;
  if p_which = 'start' or v_new_start is distinct from v_row.start_manual then
    v_new.start_manual_at := now();
  end if;
  if p_which = 'end' then
    v_new.end_manual_at := now();
  end if;
  if public.eff_start(v_new) > public.eff_end(v_new) then
    raise exception 'bad_request';
  end if;

  update public.boundaries
     set start_manual = v_new.start_manual,
         end_manual = v_new.end_manual,
         start_manual_at = v_new.start_manual_at,
         end_manual_at = v_new.end_manual_at
   where city_id = p_city and bid = p_bid;

  return public.app_boundary_row(p_city, p_bid);
end;
$$;
