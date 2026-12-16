-- 39차(사용자 요청 2026-11-07): 통제정보를 도시 바운더리로 자르지 않고 원본 ammana(아마나, 16종) 칸으로 나눈다.
-- 도시마다 아마나 하나: 관리자가 [도시 설정]에서 고른 값(cities.control_ammana) — 없으면 러너가 도시 이름으로 자동(ci/digging.py AMMANA_KEYWORDS).
-- 고를 목록 = 러너가 매 실행 원본에서 본 아마나 값·건수(control_info_ammana, 서비스 키만 씀).
-- 화면: 오늘 카드 [통제정보 내려받기] 밑 "최신 업데이트" = 그 도시 최신 '완료' 파일의 finished_at, '없음'이면 그 이유(error).
-- 20261107000100의 함수는 고치지 않고, 바꾸는 것만 create or replace(그 정의를 바탕으로).
alter table public.cities add column control_ammana text check (control_ammana is null or length(control_ammana) between 1 and 255);

create table public.control_info_ammana (
  value text primary key check (length(value) between 1 and 255),
  count int not null,
  day date not null
);
alter table public.control_info_ammana enable row level security;
revoke all on public.control_info_ammana from public, anon, authenticated;

-- 러너: 이번 원본의 아마나 값·건수로 목록을 통째로 바꾼다. p_values = [{value, count}].
create function public.control_info_ammana_record(p_day date, p_values jsonb)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
begin
  if p_day is null or p_values is null or jsonb_typeof(p_values) <> 'array' then
    raise exception 'bad_request';
  end if;
  delete from public.control_info_ammana where true;
  insert into public.control_info_ammana (value, count, day)
  select v, sum(n)::int, p_day
    from (select left(btrim(e->>'value'), 255) as v, coalesce((e->>'count')::int, 0) as n
            from jsonb_array_elements(p_values) as e) as x
   where v <> ''
   group by v;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- 러너: 도시 전부(바운더리 없어도 — 39차부터 아마나로 나눈다) + 관리자가 고른 아마나(null = 자동).
create or replace function public.control_info_cities()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'ammana', c.control_ammana) order by c.id), '[]')
    from public.cities as c;
$$;

-- 관리자 [도시 설정] "통제정보 아마나": {choice(null = 자동), values: [{value, count}](건수 많은 순), day(목록을 본 날)}.
create function public.app_control_info_ammana(p_actor text, p_city bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_choice text;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select control_ammana into v_choice from public.cities where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object(
    'choice', v_choice,
    'values', coalesce((select jsonb_agg(jsonb_build_object('value', a.value, 'count', a.count) order by a.count desc, a.value)
                          from public.control_info_ammana as a), '[]'),
    'day', (select max(day) from public.control_info_ammana));
end;
$$;

-- 관리자: 아마나 고르기(null·빈 글 = 자동). 다음 받기부터 적용.
create function public.app_control_info_set_ammana(p_actor text, p_city bigint, p_value text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_value text := nullif(btrim(p_value), '');
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if v_value is not null and length(v_value) > 255 then
    raise exception 'bad_request';
  end if;
  update public.cities set control_ammana = v_value where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  return public.app_control_info_ammana(p_actor, p_city);
end;
$$;

-- 도시 버튼 상태(20261107000100 정의 + latest.error·finished_at, days[].finished_at). latest.error = '없음'의 이유
-- (예: "통제정보 아마나를 [도시 설정]에서 골라 주세요" — 조사자도 보고 관리자에게 알리게).
create or replace function public.app_control_info_status(p_actor text, p_city bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_last public.control_info;
  v_run public.control_info_runs;
begin
  v_me := public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  if p_city is null then
    raise exception 'bad_request';
  end if;
  select * into v_last from public.control_info where city_id = p_city and status in ('완료', '없음') order by day desc limit 1;
  select * into v_run from public.control_info_runs order by day desc limit 1;
  return jsonb_build_object(
    'city_id', p_city,
    'latest', case when v_last.day is null then null else jsonb_build_object(
      'day', v_last.day, 'status', v_last.status, 'count', v_last.count, 'file_name', v_last.file_name, 'size', v_last.size,
      'error', v_last.error, 'finished_at', v_last.finished_at) end,
    'days', coalesce((select jsonb_agg(jsonb_build_object('day', d.day, 'count', d.count, 'size', d.size, 'file_name', d.file_name,
                                                          'finished_at', d.finished_at)
                       order by d.day desc) from (select * from public.control_info
                       where city_id = p_city and status = '완료' order by day desc limit 366) as d), '[]'),
    'run', case when v_run.day is null then null else jsonb_build_object(
      'day', v_run.day, 'status', v_run.status, 'finished_at', v_run.finished_at,
      'error', case when (v_me->>'is_admin')::boolean or v_run.error = 'PAR 만료' then v_run.error end) end);
end;
$$;

revoke all on function public.control_info_ammana_record(date, jsonb) from public, anon, authenticated;
revoke all on function public.app_control_info_ammana(text, bigint) from public, anon, authenticated;
revoke all on function public.app_control_info_set_ammana(text, bigint, text) from public, anon, authenticated;
grant execute on function public.control_info_ammana_record(date, jsonb) to service_role;
grant execute on function public.app_control_info_ammana(text, bigint) to service_role;
grant execute on function public.app_control_info_set_ammana(text, bigint, text) to service_role;
