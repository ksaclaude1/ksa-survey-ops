-- 10차: 외부 API(회사 내부 관리 사이트가 서버끼리 부른다) — 조회(GET /api/v1/…, API 키) + 웹훅(우리가 POST, HMAC 서명).
--   api_keys      — 키 원문은 저장하지 않는다(sha256만). 만들 때 화면에 한 번만 보인다. revoked_at이 있으면 끝.
--   api_webhooks  — 서명하려면 비밀값이 필요해 원문을 저장한다(서비스 키만 읽는 표, RLS 켬, 만든 뒤 화면·API로 다시 안 나감).
--                   내부용 도구라 받아들인다 — 새고 의심되면 웹훅을 지우고 다시 만든다(docs/external-api.md).
--   boundaries.api_at — 시각 열이 없는 값(조사자·비고·연장·종류·주차)이 바뀐 시각. updated_at = 이것과 *_at 중 가장 늦은 것.
-- 함수는 모두 service_role만(Edge 함수·러너가 부른다). app_dashboard 등 기존 함수는 다시 정의하지 않는다.

alter table public.boundaries add column if not exists api_at timestamptz not null default now();

create function public.boundaries_api_touch()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'UPDATE' and (new.assignee, new.note, new.length_m, new.kind, new.week)
                          is distinct from (old.assignee, old.note, old.length_m, old.kind, old.week) then
    new.api_at := now();
  end if;
  return new;
end;
$$;

create trigger boundaries_api_touch
  before update on public.boundaries
  for each row execute function public.boundaries_api_touch();

-- 도시 이름이 바뀌면 행의 city 값이 바뀐다 — 그 도시 행의 api_at을 올려 updated_since로도 보이게(리뷰 M7).
create function public.cities_api_touch()
returns trigger
language plpgsql
as $$
begin
  if new.name is distinct from old.name then
    update public.boundaries set api_at = now() where city_id = new.id;
  end if;
  return null;
end;
$$;

create trigger cities_api_touch
  after update of name on public.cities
  for each row execute function public.cities_api_touch();

create table public.api_keys (
  id bigserial primary key,
  label text not null check (length(label) between 1 and 40),
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  key_tail text not null check (length(key_tail) = 4), -- 화면에서 어느 키인지 알아보는 끝 4글자
  created_by text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
alter table public.api_keys enable row level security;
revoke all on public.api_keys from public, anon, authenticated;

create table public.api_webhooks (
  id bigserial primary key,
  label text not null check (length(label) between 1 and 40),
  url text not null check (url ~ '^https://[^\s]+$' and length(url) <= 500),
  secret text not null,
  events text[] not null check (cardinality(events) >= 1
                                and events <@ array['compute.finished', 'boundary.changed', 'boundaries.changed', 'daily.updated']),
  active boolean not null default true,
  created_by text,
  created_at timestamptz not null default now(),
  last_event text,
  last_status int, -- 받는 쪽 HTTP 상태(네트워크 실패면 null + last_error)
  last_error text,
  last_sent_at timestamptz
);
alter table public.api_webhooks enable row level security;
revoke all on public.api_webhooks from public, anon, authenticated;
revoke all on sequence public.api_keys_id_seq, public.api_webhooks_id_seq from public, anon, authenticated;

-- ---- 관리([설정] → [외부 API], 관리자만) ----

create function public.api_webhook_row(w public.api_webhooks) returns jsonb
language sql immutable
as $$ select jsonb_build_object('id', w.id, 'label', w.label, 'url', w.url, 'events', to_jsonb(w.events), 'active', w.active,
                                'created_at', w.created_at, 'last_event', w.last_event, 'last_status', w.last_status,
                                'last_error', w.last_error, 'last_sent_at', w.last_sent_at) $$;

create function public.api_key_row(k public.api_keys) returns jsonb
language sql immutable
as $$ select jsonb_build_object('id', k.id, 'label', k.label, 'tail', k.key_tail, 'created_by', k.created_by,
                                'created_at', k.created_at, 'last_used_at', k.last_used_at, 'revoked_at', k.revoked_at) $$;

create function public.app_api_list(p_actor text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  return jsonb_build_object(
    'keys', coalesce((select jsonb_agg(public.api_key_row(k) order by k.id) from public.api_keys as k), '[]'::jsonb),
    'webhooks', coalesce((select jsonb_agg(public.api_webhook_row(w) order by w.id) from public.api_webhooks as w), '[]'::jsonb));
end;
$$;

create function public.app_api_key_create(p_actor text, p_label text, p_hash text, p_tail text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.api_keys;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_label is null or length(p_label) not between 1 and 40 or p_hash !~ '^[0-9a-f]{64}$' or length(p_tail) <> 4 then
    raise exception 'bad_request';
  end if;
  insert into public.api_keys (label, key_hash, key_tail, created_by) values (p_label, p_hash, p_tail, p_actor)
  returning * into v_row;
  return public.api_key_row(v_row);
end;
$$;

create function public.app_api_key_revoke(p_actor text, p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.api_keys;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  update public.api_keys set revoked_at = coalesce(revoked_at, now()) where id = p_id returning * into v_row;
  if not found then
    raise exception 'not_found';
  end if;
  return public.api_key_row(v_row);
end;
$$;

create function public.app_api_webhook_create(p_actor text, p_label text, p_url text, p_events text[], p_secret text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.api_webhooks;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_label is null or length(p_label) not between 1 and 40 or p_url is null or p_url !~ '^https://[^\s]+$'
     or length(p_url) > 500 or p_events is null or cardinality(p_events) < 1
     or not p_events <@ array['compute.finished', 'boundary.changed', 'boundaries.changed', 'daily.updated']
     or p_secret is null or length(p_secret) < 32 then
    raise exception 'bad_request';
  end if;
  insert into public.api_webhooks (label, url, events, secret, created_by)
  values (p_label, p_url, p_events, p_secret, p_actor)
  returning * into v_row;
  return public.api_webhook_row(v_row);
end;
$$;

create function public.app_api_webhook_set(p_actor text, p_id bigint, p_active boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.api_webhooks;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  update public.api_webhooks set active = coalesce(p_active, active) where id = p_id returning * into v_row;
  if not found then
    raise exception 'not_found';
  end if;
  return public.api_webhook_row(v_row);
end;
$$;

create function public.app_api_webhook_delete(p_actor text, p_id bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  delete from public.api_webhooks where id = p_id;
  if not found then
    raise exception 'not_found';
  end if;
end;
$$;

-- [테스트 보내기]: 관리자 확인 뒤 그 웹훅의 주소·비밀값(Edge 함수 안에서만 쓰고 화면엔 안 보낸다).
create function public.app_api_webhook_target(p_actor text, p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.api_webhooks;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select * into v_row from public.api_webhooks where id = p_id;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('id', v_row.id, 'url', v_row.url, 'secret', v_row.secret);
end;
$$;

-- ---- 보내는 쪽(Edge·러너) ----

create function public.api_webhooks_for(p_event text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', w.id, 'url', w.url, 'secret', w.secret) order by w.id), '[]'::jsonb)
    from public.api_webhooks as w where w.active and p_event = any (w.events)
$$;

create function public.api_webhook_result(p_id bigint, p_event text, p_status int, p_error text)
returns void
language sql
security definer
set search_path = public
as $$
  update public.api_webhooks
     set last_event = p_event, last_status = p_status, last_error = left(p_error, 300), last_sent_at = now()
   where id = p_id
$$;

-- ---- 조회 API ----

-- 키 확인 + 마지막 사용 시각. 맞는(끝나지 않은) 키면 id, 아니면 null.
create function public.api_key_use(p_hash text)
returns bigint
language sql
security definer
set search_path = public
as $$
  update public.api_keys set last_used_at = now() where key_hash = p_hash and revoked_at is null returning id
$$;

-- 도시 = 이름 또는 id(이름이 먼저 — 숫자 이름 도시도 이름으로 찾게). 없으면 not_found.
create function public.api_city_id(p_city text)
returns bigint
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_id bigint;
begin
  select c.id into v_id from public.cities as c where c.name = p_city;
  if v_id is null and p_city ~ '^\d{1,18}$' then
    select c.id into v_id from public.cities as c where c.id = p_city::bigint;
  end if;
  if v_id is null then
    raise exception 'not_found';
  end if;
  return v_id;
end;
$$;

create function public.api_cities()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id, 'name', c.name, 'sheet_only', c.sheet_only, 'period_from', c.period_from, 'period_to', c.period_to,
           'main_period_from', c.main_period_from, 'main_period_to', c.main_period_to) order by c.id), '[]'::jsonb)
    from public.cities as c
$$;

-- 바운더리 행(GET boundaries·boundary.changed·compute.finished가 같은 모양). updated_at = 값이 바뀐 가장 늦은 시각 —
-- 날짜만으로 진행예정→진행중이 되는 순간(보이는 시작일의 리야드 0시)도 넣어, updated_since만 따라가도 놓치지 않게.
create function public.api_boundary_rows(p_city bigint, p_kind text, p_status text, p_since timestamptz, p_bid text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(r.j order by r.bid collate "C"), '[]'::jsonb)
    from (
      select v.bid, jsonb_build_object(
               'city', c.name, 'city_id', c.id, 'bid', v.bid, 'kind', v.kind, 'assignee', v.assignee, 'week', v.week,
               'status', v.status, 'status_by_hand', v.status_by_hand,
               'start_date', v.start_date, 'start_kind', v.start_kind, 'end_date', v.end_date, 'end_kind', v.end_kind,
               'length_m', v.length_m, 'done_m', v.done_m_shown, 'done_rk4_m', v.done_rk4_m, 'note', v.note,
               'updated_at', u.at) as j
        from public.v_boundaries as v
        join public.boundaries as b on b.city_id = v.city_id and b.bid = v.bid
        join public.cities as c on c.id = v.city_id
        cross join lateral (select greatest(
            b.api_at, b.manual_at, b.start_manual_at, b.end_manual_at, b.start_auto_at, b.end_auto_at, b.done_m_at,
            b.status_manual_at, b.status_auto_at,
            case when v.start_date <= (now() at time zone 'Asia/Riyadh')::date
                 then v.start_date::timestamp at time zone 'Asia/Riyadh' end) as at) as u
       where v.city_id = p_city
         and (p_kind is null or v.kind = p_kind)
         and (p_status is null or v.status = p_status)
         and (p_bid is null or v.bid = p_bid)
         and (p_since is null or u.at > p_since)
    ) as r
$$;

create function public.api_boundaries(p_city text, p_kind text, p_status text, p_since timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$ select public.api_boundary_rows(public.api_city_id(p_city), p_kind, p_status, p_since, null) $$;

-- 일일: 조사자별 완료 연장(daily_done)과 조사 거리(daily_km)를 (날, 이름)으로 합치고, 그 날 제출(submissions)을 붙인다.
create function public.api_daily_rows(p_city bigint, p_from date, p_to date)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'city', c.name, 'city_id', c.id, 'day', x.day, 'name', x.name,
           'done_m', d.done_m, 'done_boundaries', d.done_boundaries, 'km', k.km, 'km_source', k.source,
           'submitted', s.state) order by x.day, x.name collate "C"), '[]'::jsonb)
    from (select day, name from public.daily_done where city_id = p_city and day between p_from and p_to
          union
          select day, name from public.daily_km where city_id = p_city and day between p_from and p_to) as x
    join public.cities as c on c.id = p_city
    left join public.daily_done as d on d.city_id = p_city and d.day = x.day and d.name = x.name
    left join public.daily_km as k on k.city_id = p_city and k.day = x.day and k.name = x.name
    left join public.submissions as s on s.day = x.day and s.name = x.name
$$;

create function public.api_daily(p_city text, p_from date, p_to date)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$ select public.api_daily_rows(public.api_city_id(p_city), p_from, p_to) $$;

-- 화면 KPI(web/js/lib/format.js kpi·combinedKpi)와 같은 계산: 완료 행은 연장 전체, 나머지는 min(done_m, 연장).
-- 전체 = 도시 total_m(있으면, 골목) + 메인 칸 연장 합 — total_src '시트'면 메인을 더하지 않는다(시트 수치가 이미 전체).
create function public.api_summary(p_city text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_city public.cities;
  v_kinds jsonb;
  v_alley_total double precision;
  v_main_total double precision;
  v_done double precision;
  v_total double precision;
begin
  select * into v_city from public.cities where id = public.api_city_id(p_city);
  select coalesce(sum(v.length_m) filter (where v.kind = 'alley'), 0), coalesce(sum(v.length_m) filter (where v.kind = 'main'), 0),
         coalesce(sum(case when v.status = '완료' then v.length_m else least(v.done_m_shown, v.length_m) end), 0)
    into v_alley_total, v_main_total, v_done
    from public.v_boundaries as v where v.city_id = v_city.id;
  v_total := coalesce(v_city.total_m, v_alley_total)
             + case when v_city.total_m is not null and v_city.total_src = '시트' then 0 else v_main_total end;
  return jsonb_build_object(
    'city', v_city.name, 'city_id', v_city.id,
    'total_m', v_total, 'done_m', v_done,
    'progress_pct', case when v_total > 0 then round(least(100, v_done / v_total * 100)::numeric, 1) else 0 end,
    'counts', jsonb_build_object(
      '진행예정', (select count(*) from public.v_boundaries as v where v.city_id = v_city.id and v.status = '진행예정'),
      '진행중', (select count(*) from public.v_boundaries as v where v.city_id = v_city.id and v.status = '진행중'),
      '완료', (select count(*) from public.v_boundaries as v where v.city_id = v_city.id and v.status = '완료')),
    'last_run', (select jsonb_build_object('day', r.day, 'status', r.status, 'finished_at', r.finished_at)
                   from public.compute_runs as r order by r.id desc limit 1));
end;
$$;

-- compute.finished 본문(러너가 run을 끝낸 뒤): run 정보 + 그 run에서 기록한 도시마다 p_since 뒤 바뀐 바운더리와 그날 일일 행.
create function public.api_compute_finished(p_run bigint, p_cities text[], p_since timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'run', (select jsonb_build_object('id', r.id, 'day', r.day, 'status', r.status, 'reason', r.reason, 'warnings', r.warnings,
                                      'finished_at', r.finished_at)
              from public.compute_runs as r where r.id = p_run),
    'cities', coalesce((select jsonb_agg(jsonb_build_object(
                          'city', c.name, 'city_id', c.id, 'day', r.day,
                          'boundaries', public.api_boundary_rows(c.id, null, null, p_since, null),
                          'daily', public.api_daily_rows(c.id, r.day, r.day)) order by c.id)
                          from public.cities as c, public.compute_runs as r
                         where r.id = p_run and c.name = any (p_cities)), '[]'::jsonb))
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.boundaries_api_touch()', 'public.cities_api_touch()',
    'public.api_webhook_row(public.api_webhooks)', 'public.api_key_row(public.api_keys)',
    'public.app_api_list(text)', 'public.app_api_key_create(text, text, text, text)', 'public.app_api_key_revoke(text, bigint)',
    'public.app_api_webhook_create(text, text, text, text[], text)', 'public.app_api_webhook_set(text, bigint, boolean)',
    'public.app_api_webhook_delete(text, bigint)', 'public.app_api_webhook_target(text, bigint)',
    'public.api_webhooks_for(text)', 'public.api_webhook_result(bigint, text, int, text)', 'public.api_key_use(text)',
    'public.api_city_id(text)', 'public.api_cities()', 'public.api_boundary_rows(bigint, text, text, timestamptz, text)',
    'public.api_boundaries(text, text, text, timestamptz)', 'public.api_daily_rows(bigint, date, date)',
    'public.api_daily(text, date, date)', 'public.api_summary(text)', 'public.api_compute_finished(bigint, text[], timestamptz)']
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
