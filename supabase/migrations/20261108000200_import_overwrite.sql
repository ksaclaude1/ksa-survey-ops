-- 44차(사용자 요청 2026-11-08 "덮어쓰기가 되거나 추가 되거나 선택할 수 있어야 돼"): 바운더리 가져오기의 [덮어쓰기].
-- 한 도시·한 종류(골목길 alley | 메인도로 main)의 바운더리를 전부 지우고 새 파일의 바운더리로 처음부터 시작한다(사용자 결정
-- "전부 새로 시작"). 기존 함수는 다시 정의하지 않는다(새 표 둘·새 함수 둘).
--
-- 새 묶음은 본문 상한(200 KB·200행) 때문에 여러 번 나눠 온다 — 한 트랜잭션으로 바꾸려고 먼저 묶음을 쌓아 두고
-- (app_boundaries_stage, token·part마다 — 같은 part를 다시 보내면 덮어씀) 마지막에 한 번(app_boundaries_overwrite)
-- 지우기 + 넣기를 같이 한다. 중간에 멈추면 아무것도 안 바뀐 채 쌓아 둔 묶음만 남는다(하루 지나면 다음 쌓기가 지움).
-- 같은 token으로 다시 확정하면(응답이 끊겨 [이어서 하기]) 처음 결과를 그대로 준다(boundary_overwrites).
--
-- 지우는 것(그 도시·그 종류만): boundaries 행 전부(상태·담당자·시작일·완료일·완료 연장·현장 완료·영상 조사가 다 이 행의 열),
-- 그 bid들의 counted_links·assign_runs 항목(16차 boundary_purge — 계산 중이면 409 compute_running) + 그 종류의 counted_links 나머지.
-- 남기는 것: daily_done·daily_km·submissions(조사자·날짜 단위 조사 사실 — bid 없음), 다른 종류·다른 도시의 바운더리, Drive 조사 파일.
-- Drive의 옛 바운더리 파일: 확정 직후 Edge가 그 종류 폴더의 옛 파일 id를 재 이 기록에 남기고(app_overwrite_set_old),
-- 휴지통(import_trash_old)은 최신 확정 token으로 그 id만 옮긴다(app_overwrite_trash).

create table public.boundary_overwrite_parts (
  token uuid,
  part int check (part between 0 and 9999),
  city_id bigint not null references public.cities on delete cascade,
  kind text not null check (kind in ('alley', 'main')),
  rows jsonb not null,
  at timestamptz not null default now(),
  primary key (token, part)
);
alter table public.boundary_overwrite_parts enable row level security;
revoke all on table public.boundary_overwrite_parts from public, anon, authenticated;

-- 확정 기록 — 바운더리(alley·main)는 app_boundaries_overwrite가, 링크(link)는 app_link_overwrite가 남긴다.
-- seq = 확정 순서(그 도시·종류의 가장 큰 seq = 최신). old_files = 확정 때 Edge가 잰 "옛 파일"[{id, name}] — 휴지통은
-- 최신 확정의 token으로만, 이 목록의 id만 옮긴다(리뷰 I1: 관리자 둘이 겹쳐 덮어써도 남의 새 파일을 안 옮김). old_set = 목록을 쟀음.
create table public.boundary_overwrites (
  token uuid primary key,
  seq bigint generated always as identity,
  city_id bigint references public.cities on delete cascade,
  kind text not null check (kind in ('alley', 'main', 'link')),
  result jsonb not null,
  old_files jsonb not null default '[]',
  old_set boolean not null default false,
  at timestamptz not null default now()
);
alter table public.boundary_overwrites enable row level security;
revoke all on table public.boundary_overwrites from public, anon, authenticated;

-- 행 모양(bid·polygon·link_count·length_m·kind)·상한은 TS(boundaryRowsArg). 여기선 종류만: 행 kind(없으면 alley) = p_kind,
-- 'M-' 접두어 ⇔ main(가져오기 규칙). 빈 rows = 화면이 올리기 전에 서버가 새 판인지 보는 확인용(아무것도 안 씀).
create function public.app_boundaries_stage(p_actor text, p_city bigint, p_kind text, p_token uuid, p_part int, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_kind is null or p_kind not in ('alley', 'main') or p_token is null or p_part is null or p_part not between 0 and 9999
     or jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'bad_request';
  end if;
  perform 1 from public.cities where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  if jsonb_array_length(p_rows) = 0 then
    return jsonb_build_object('staged', 0);
  end if;
  if exists (select 1 from jsonb_array_elements(p_rows) as r
              where jsonb_typeof(coalesce(r.value -> 'kind', 'null')) not in ('string', 'null')
                 or coalesce(r.value ->> 'kind', 'alley') <> p_kind
                 or ((r.value ->> 'bid') like 'M-%') <> (p_kind = 'main')) then
    raise exception 'bad_request';
  end if;
  -- 한 token은 한 도시·한 종류만, 이미 확정한 token엔 더 못 쌓는다.
  if exists (select 1 from public.boundary_overwrite_parts where token = p_token and (city_id, kind) is distinct from (p_city, p_kind))
     or exists (select 1 from public.boundary_overwrites where token = p_token) then
    raise exception 'bad_request';
  end if;
  delete from public.boundary_overwrite_parts where at < now() - interval '1 day'; -- 멈추고 버려진 묶음
  insert into public.boundary_overwrite_parts (token, part, city_id, kind, rows)
  values (p_token, p_part, p_city, p_kind, p_rows)
  on conflict (token, part) do update set rows = excluded.rows, at = now();
  return jsonb_build_object('staged', jsonb_array_length(p_rows));
end;
$$;

-- 확정. p_parts = 쌓은 묶음 수(0..p_parts-1이 다 있어야 — 아니면 409 conflict, 화면이 처음부터 다시 쌓는다).
-- p_confirm = 두 번째 확인에서 친 글자: 도시 이름 또는 '덮어쓰기'(NFC는 Edge가 맞춘다) — 다르면 400.
-- 같은 bid(대소문자 무시)가 묶음 안에 여럿이면 앞의 것만, 다른 종류에 대소문자만 다른 같은 bid가 있으면 안 넣고 skipped로 센다.
create function public.app_boundaries_overwrite(p_actor text, p_city bigint, p_kind text, p_token uuid, p_parts int, p_confirm text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
  v_done public.boundary_overwrites;
  v_total int;
  v_links int;
  v_bids text[];
  v_inserted int;
  v_result jsonb;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_kind is null or p_kind not in ('alley', 'main') or p_token is null or p_parts is null or p_parts < 1 then
    raise exception 'bad_request';
  end if;
  -- 도시 행 잠금(boundary_purge·rename·insert_new와 같은 순서: 도시 → 바운더리 → poly_revs)
  select name into v_name from public.cities where id = p_city for no key update;
  if not found then
    raise exception 'not_found';
  end if;
  if p_confirm is distinct from v_name and p_confirm is distinct from '덮어쓰기' then
    raise exception 'bad_request';
  end if;

  select * into v_done from public.boundary_overwrites where token = p_token;
  if found then
    if (v_done.city_id, v_done.kind) is distinct from (p_city, p_kind) then
      raise exception 'bad_request';
    end if;
    return v_done.result || jsonb_build_object('replay', true, 'old_set', v_done.old_set);
  end if;

  if (select count(*) from public.boundary_overwrite_parts
       where token = p_token and city_id = p_city and kind = p_kind and part < p_parts) <> p_parts
     or exists (select 1 from public.boundary_overwrite_parts where token = p_token and part >= p_parts) then
    raise exception 'conflict';
  end if;
  select coalesce(sum(jsonb_array_length(rows)), 0) into v_total from public.boundary_overwrite_parts where token = p_token;
  if v_total = 0 then
    raise exception 'bad_request';
  end if;

  select count(*) into v_links from public.counted_links where city_id = p_city and kind = p_kind;
  v_bids := public.boundary_purge(p_city,
    (select coalesce(array_agg(bid), '{}') from public.boundaries where city_id = p_city and kind = p_kind));
  delete from public.counted_links where city_id = p_city and kind = p_kind;

  insert into public.boundaries (city_id, bid, polygon, link_count, length_m, kind)
  select p_city, n.bid, n.polygon, n.link_count, n.length_m, p_kind
    from (select distinct on (lower(r.value ->> 'bid'))
                 r.value ->> 'bid' as bid, r.value -> 'polygon' as polygon,
                 coalesce((r.value ->> 'link_count')::int, 0) as link_count,
                 coalesce((r.value ->> 'length_m')::double precision, 0) as length_m
            from public.boundary_overwrite_parts as p
            cross join lateral jsonb_array_elements(p.rows) with ordinality as r(value, n)
           where p.token = p_token
           order by lower(r.value ->> 'bid'), p.part, r.n) as n
   where not exists (select 1 from public.boundaries as b where b.city_id = p_city and lower(b.bid) = lower(n.bid))
  on conflict (city_id, bid) do nothing;
  get diagnostics v_inserted = row_count;

  perform public.poly_rev_bump(p_city); -- 트리거도 올리지만 화면이 다시 받게 확실히
  -- bids = 지운 bid(웹훅 boundaries.changed deleted — 16차 delete_kind와 같이)
  v_result := jsonb_build_object('deleted', cardinality(v_bids), 'inserted', v_inserted, 'skipped', v_total - v_inserted,
                                 'counted_links', v_links, 'bids', to_jsonb(v_bids));
  insert into public.boundary_overwrites (token, city_id, kind, result) values (p_token, p_city, p_kind, v_result);
  delete from public.boundary_overwrite_parts where token = p_token;
  return v_result || jsonb_build_object('replay', false, 'old_set', false);
end;
$$;

-- 리뷰 m-R3: 이미 확정한 token이면 그 결과(replay) — Edge가 Drive 새 파일 확인보다 먼저 본다(응답이 끊긴 뒤 다른 덮어쓰기가
-- 새 파일을 치웠어도 다시 시도가 첫 결과를 받게). 없으면 null.
create function public.app_overwrite_done(p_actor text, p_city bigint, p_kind text, p_token uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_row public.boundary_overwrites;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select * into v_row from public.boundary_overwrites where token = p_token and city_id = p_city and kind = p_kind;
  if not found then
    return null;
  end if;
  return v_row.result || jsonb_build_object('replay', true, 'old_set', v_row.old_set);
end;
$$;
revoke all on function public.app_overwrite_done(text, bigint, text, uuid) from public, anon, authenticated;
grant execute on function public.app_overwrite_done(text, bigint, text, uuid) to service_role;

-- 확정 뒤 Edge가 잰 옛 파일 목록을 한 번만 남긴다(이미 쟀으면 그대로 — 재확정 replay).
create function public.app_overwrite_set_old(p_actor text, p_city bigint, p_kind text, p_token uuid, p_files jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if jsonb_typeof(p_files) is distinct from 'array' then
    raise exception 'bad_request';
  end if;
  update public.boundary_overwrites set old_files = p_files, old_set = true
   where token = p_token and city_id = p_city and kind = p_kind and not old_set;
  if not found and not exists (select 1 from public.boundary_overwrites where token = p_token and city_id = p_city and kind = p_kind) then
    raise exception 'bad_request';
  end if;
end;
$$;

-- 링크 [덮어쓰기] 확정(링크는 DB 행이 없어 확정 = 이 기록 + 옛 파일 목록). 같은 token 다시 = 처음 것 그대로.
create function public.app_link_overwrite(p_actor text, p_city bigint, p_token uuid, p_files jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundary_overwrites;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_token is null or jsonb_typeof(p_files) is distinct from 'array' then
    raise exception 'bad_request';
  end if;
  perform 1 from public.cities where id = p_city for no key update;
  if not found then
    raise exception 'not_found';
  end if;
  select * into v_row from public.boundary_overwrites where token = p_token;
  if found then
    if (v_row.city_id, v_row.kind) is distinct from (p_city, 'link') then
      raise exception 'bad_request';
    end if;
    return jsonb_build_object('old', jsonb_array_length(v_row.old_files), 'replay', true);
  end if;
  insert into public.boundary_overwrites (token, city_id, kind, result, old_files, old_set)
  values (p_token, p_city, 'link', '{}', p_files, true);
  return jsonb_build_object('old', jsonb_array_length(p_files), 'replay', false);
end;
$$;

-- 휴지통으로 옮길 목록: 그 token이 그 도시·종류의 최신 확정일 때만(아니면 409 superseded — 아무것도 안 옮김).
-- p_done = 방금 옮긴 id들(목록에서 뺀다 — [휴지통 다시 시도]는 남은 것만). 돌려주는 값 = 아직 남은 목록.
create function public.app_overwrite_trash(p_actor text, p_city bigint, p_kind text, p_token uuid, p_done jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundary_overwrites;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if jsonb_typeof(p_done) is distinct from 'array' then
    raise exception 'bad_request';
  end if;
  perform 1 from public.cities where id = p_city for no key update;
  select * into v_row from public.boundary_overwrites
   where token = p_token and city_id = p_city and kind = p_kind and old_set for update;
  if not found then
    raise exception 'bad_request';
  end if;
  if exists (select 1 from public.boundary_overwrites where city_id = p_city and kind = p_kind and seq > v_row.seq) then
    raise exception 'superseded';
  end if;
  update public.boundary_overwrites
     set old_files = coalesce((select jsonb_agg(f) from jsonb_array_elements(old_files) as f
                                where (f ->> 'id') not in (select jsonb_array_elements_text(p_done))), '[]'::jsonb)
   where token = p_token
  returning old_files into v_row.old_files;
  return v_row.old_files;
end;
$$;

revoke all on function public.app_overwrite_set_old(text, bigint, text, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.app_link_overwrite(text, bigint, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.app_overwrite_trash(text, bigint, text, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.app_overwrite_set_old(text, bigint, text, uuid, jsonb) to service_role;
grant execute on function public.app_link_overwrite(text, bigint, uuid, jsonb) to service_role;
grant execute on function public.app_overwrite_trash(text, bigint, text, uuid, jsonb) to service_role;
revoke all on function public.app_boundaries_stage(text, bigint, text, uuid, int, jsonb) from public, anon, authenticated;
revoke all on function public.app_boundaries_overwrite(text, bigint, text, uuid, int, text) from public, anon, authenticated;
grant execute on function public.app_boundaries_stage(text, bigint, text, uuid, int, jsonb) to service_role;
grant execute on function public.app_boundaries_overwrite(text, bigint, text, uuid, int, text) to service_role;
