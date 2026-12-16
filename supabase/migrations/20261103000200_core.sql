-- 홈페이지 핵심 테이블: 도시·바운더리·그날 제출·일일 조사거리·설정. 그리고 한 번에 다 내려주는 app_dashboard.
-- 중개 함수만 서비스 키로 쓴다: 표는 RLS를 켜고 정책을 두지 않는다.
create table public.cities (
  id bigint generated always as identity primary key,
  name text unique not null check (length(name) between 1 and 30),
  last_processed_day date,
  created_at timestamptz default now()
);
alter table public.cities enable row level security;

create table public.boundaries (
  city_id bigint references public.cities on delete cascade,
  bid text check (length(bid) between 1 and 60),
  polygon jsonb not null, -- [[[lon,lat],…],…] ring 목록
  link_count int not null default 0,
  length_m double precision not null default 0,
  assignee text references public.users (name),
  status_auto text not null default '진행예정' check (status_auto in ('진행예정', '진행중', '완료')),
  done_m double precision not null default 0,
  manual_done boolean not null default false,
  manual_by text,
  manual_at timestamptz,
  start_auto date,
  start_flag text check (start_flag in ('자동', '추정')),
  start_manual date,
  end_auto date,
  end_flag text check (end_flag in ('자동', '추정')),
  end_manual date,
  note text not null default '',
  primary key (city_id, bid)
);
alter table public.boundaries enable row level security;

create table public.submissions (
  day date,
  name text references public.users (name),
  state text not null check (state in ('완료', '없음')),
  rst_files int not null default 0,
  at timestamptz not null default now(),
  primary key (day, name)
);
alter table public.submissions enable row level security;

create table public.daily_km (
  city_id bigint references public.cities on delete cascade,
  day date,
  name text references public.users (name),
  km double precision not null check (km >= 0),
  source text not null check (source in ('자동', '시트')),
  primary key (city_id, day, name)
);
alter table public.daily_km enable row level security;

create table public.settings (
  key text primary key,
  value jsonb not null
);
alter table public.settings enable row level security;
insert into public.settings (key, value) values ('deadline', '"17:00"');

-- 화면에 보여줄 값 = 사람이 손댔으면 그 값(수동), 아니면 자동 값. boundaries 자체(자동 계산 결과)는 그대로 두고
-- 이 뷰에서만 합친다. 뷰는 기본적으로 소유자 권한으로 boundaries를 읽어 RLS를 건너뛰므로(= RLS로 못 막음),
-- anon·authenticated에 직접 노출하지 않는다 — app_dashboard만 이 뷰를 쓴다.
create view public.v_boundaries as
select
  b.*,
  case when b.manual_done then '완료' else b.status_auto end as status,
  coalesce(b.start_manual, b.start_auto) as start_date,
  case when b.start_manual is not null then '수정됨' else b.start_flag end as start_kind,
  coalesce(b.end_manual, b.end_auto) as end_date,
  case when b.end_manual is not null then '수정됨' else b.end_flag end as end_kind
from public.boundaries as b;

revoke all on public.v_boundaries from public, anon, authenticated;

-- 홈페이지 한 번 조회. 로그인한 사람이면(app_me가 찾으면) 관리자든 조사자든 같은 데이터를 본다
-- (PRD §3 — 관리자·조사자 페이지 공유). p_city_id가 없으면 첫 도시(id 순), 있는데 없는 도시면 not_found.
-- 도시가 하나도 없으면 city_id는 null, 나머지(조사자·제출·바운더리·일일거리)는 빈 배열.
create function public.app_dashboard(p_actor text, p_city_id bigint, p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_cities jsonb;
  v_city public.cities;
  v_deadline jsonb;
begin
  v_me := public.app_me(p_actor);

  v_cities := coalesce(
    (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.id) from public.cities as c),
    '[]'::jsonb);
  v_deadline := coalesce((select s.value from public.settings as s where s.key = 'deadline'), 'null'::jsonb);

  if p_city_id is not null then
    select * into v_city from public.cities as c where c.id = p_city_id;
    if not found then
      raise exception 'not_found';
    end if;
  else
    select * into v_city from public.cities as c order by c.id limit 1;
  end if;

  if v_city.id is null then
    return jsonb_build_object(
      'me', v_me, 'cities', v_cities, 'city_id', null::bigint, 'today', p_today, 'deadline', v_deadline,
      'last_processed_day', null::date, 'surveyors', '[]'::jsonb, 'submissions', '[]'::jsonb,
      'boundaries', '[]'::jsonb, 'daily', '[]'::jsonb);
  end if;

  return jsonb_build_object(
    'me', v_me,
    'cities', v_cities,
    'city_id', v_city.id,
    'today', p_today,
    'deadline', v_deadline,
    'last_processed_day', v_city.last_processed_day,
    'surveyors', coalesce(
      (select jsonb_agg(u.name order by u.name collate "C") from public.users as u where u.active and u.is_surveyor),
      '[]'::jsonb),
    'submissions', coalesce(
      (select jsonb_agg(jsonb_build_object('name', s.name, 'state', s.state, 'rst_files', s.rst_files) order by s.name collate "C")
         from public.submissions as s where s.day = p_today),
      '[]'::jsonb),
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object(
          'bid', b.bid, 'polygon', b.polygon, 'link_count', b.link_count, 'length_m', b.length_m,
          'assignee', b.assignee, 'status', b.status, 'done_m', b.done_m, 'manual_done', b.manual_done,
          'start_date', b.start_date, 'start_kind', b.start_kind, 'end_date', b.end_date, 'end_kind', b.end_kind,
          'note', b.note) order by b.bid collate "C")
         from public.v_boundaries as b where b.city_id = v_city.id),
      '[]'::jsonb),
    'daily', coalesce(
      (select jsonb_agg(jsonb_build_object('day', d.day, 'name', d.name, 'km', d.km) order by d.day desc, d.name collate "C")
         from public.daily_km as d where d.city_id = v_city.id),
      '[]'::jsonb)
  );
end;
$$;

revoke all on function public.app_dashboard(text, bigint, date) from public, anon, authenticated;
grant execute on function public.app_dashboard(text, bigint, date) to service_role;
