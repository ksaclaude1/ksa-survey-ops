-- 16차: 바운더리 현황 [편집] — 개별 삭제 · 종류(표) 전체 삭제 · 이름(bid) 바꾸기. 관리자만, service_role만 부른다.
-- 기존 함수는 다시 정의하지 않는다(새 함수 넷만).
--
-- (도시, bid)로 묶인 것 전부(마이그레이션 전체를 훑은 결과):
--   boundaries (PK)                  — 지움 / bid 바꿈(api_at도 올려 조회 API updated_since에 보이게)
--   counted_links.bid                — 지움 / 바꿈. 엔진은 (종류, 링크) 키만 쓰지만 동결 판정(bid = any(v_frozen))·
--                                      frozen_counted(boundaries와 bid로 join)이 bid를 본다
--   assign_runs.items [{bid,…}]      — 그 항목을 뺌 / bid 바꿈(되돌리기·last_assign이 그대로 돈다)
--   assign_runs.prev {bid: …}        — 그 키를 뺌 / 키 이름 바꿈
--   compute_runs.warnings(문장 속 bid) — 지난 기록이라 그대로
--   daily_done·daily_km·submissions  — 조사자·날짜 단위(bid 없음), 그대로
-- Drive(바운더리 txt {bid}.txt)는 Edge(actions/boundary_edit.ts)가 SQL 뒤에 맞춘다.

-- 지우기 공통(내부용 — 권한 확인은 부르는 쪽). p_bids 중 실제로 지운 bid를 정렬해 돌려준다.
create function public.boundary_purge(p_city bigint, p_bids text[])
returns text[]
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bids text[];
begin
  -- 도시 행 잠금(리뷰 I1, N1: no key update — 이 도시를 FK로 가리키는 다른 표의 삽입은 막지 않는다): 같은 도시의 편집끼리·compute_record와 차례로 — 대소문자 쌍둥이·교착 방지(delete_kind는 이미 잡음, 재진입 무해).
  perform 1 from public.cities where id = p_city for no key update;
  -- 계산 중이면 막는다(리뷰 (1)): compute_targets를 읽은 뒤 엔진이 도는 동안 바꾸면 compute_record가 옛/지운 bid로 센 링크를 넣는다.
  -- 3시간 넘게 queued/running인 run은 죽은 러너로 보고 막지 않는다.
  if exists (select 1 from public.compute_runs
              where status in ('queued', 'running') and requested_at > now() - interval '3 hours') then
    raise exception 'compute_running';
  end if;
  -- 잠금은 bid 순서(배분 확정과 같은 순서 — 교착 방지)
  select coalesce(array_agg(b.bid order by b.bid), '{}') into v_bids
    from (select bid from public.boundaries where city_id = p_city and bid = any (p_bids) order by bid for update) as b;
  if cardinality(v_bids) = 0 then
    return v_bids;
  end if;

  delete from public.counted_links where city_id = p_city and bid = any (v_bids);
  update public.assign_runs as r
     set items = coalesce((select jsonb_agg(t.e order by t.o) from jsonb_array_elements(r.items) with ordinality as t(e, o)
                            where not ((t.e ->> 'bid') = any (v_bids))), '[]'::jsonb),
         prev = r.prev - v_bids
   where r.city_id = p_city
     and exists (select 1 from jsonb_array_elements(r.items) as e where (e ->> 'bid') = any (v_bids));
  delete from public.boundaries where city_id = p_city and bid = any (v_bids);
  return v_bids;
end;
$$;

-- 개별·선택 삭제. 없는 bid는 무시(그사이 다른 관리자가 지웠으면 deleted 0). 1~2000개.
create function public.app_boundary_delete(p_actor text, p_city bigint, p_bids jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_in text[];
  v_bids text[];
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  -- case로 감싼다(리뷰 M5): or는 단락 평가가 보장되지 않아 배열이 아니면 jsonb_array_length가 오류를 낼 수 있다.
  if (case when jsonb_typeof(p_bids) = 'array'
          then jsonb_array_length(p_bids) not between 1 and 2000
               or exists (select 1 from jsonb_array_elements(p_bids) as e where jsonb_typeof(e) <> 'string')
          else true end) then
    raise exception 'bad_request';
  end if;
  perform 1 from public.cities where id = p_city;
  if not found then
    raise exception 'not_found';
  end if;
  select array_agg(e) into v_in from jsonb_array_elements_text(p_bids) as e;
  v_bids := public.boundary_purge(p_city, v_in);
  return jsonb_build_object('deleted', cardinality(v_bids), 'bids', to_jsonb(v_bids));
end;
$$;

-- 한 표(종류) 전체 삭제. 확인 이름 = 도시 이름(도시 삭제와 같은 규칙 — NFC는 Edge가 맞춘다).
create function public.app_boundary_delete_kind(p_actor text, p_city bigint, p_kind text, p_confirm text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
  v_bids text[];
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_kind is null or p_kind not in ('alley', 'main') then
    raise exception 'bad_request';
  end if;
  select name into v_name from public.cities where id = p_city for no key update;
  if not found then
    raise exception 'not_found';
  end if;
  if p_confirm is distinct from v_name then
    raise exception 'bad_request';
  end if;
  v_bids := public.boundary_purge(p_city,
    (select coalesce(array_agg(bid), '{}') from public.boundaries where city_id = p_city and kind = p_kind));
  return jsonb_build_object('deleted', cardinality(v_bids), 'bids', to_jsonb(v_bids));
end;
$$;

-- 이름 바꾸기. 새 이름: 앞뒤 공백 없음, 1~60자, 'M-'로 시작 ⇔ 메인도로(가져오기 규칙), 그 도시 안에서 유일(두 종류 합쳐 —
-- PK가 (도시, bid), 여기선 대소문자도 무시). 같은 이름이면 아무것도 안 하고 지금 행. 돌려주는 값 = app_boundary_row(현황 표 행 모양).
create function public.app_boundary_rename(p_actor text, p_city bigint, p_bid text, p_new_bid text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_new_bid is null or p_new_bid <> btrim(p_new_bid) or length(p_new_bid) not between 1 and 60 then
    raise exception 'bad_request';
  end if;
  -- 도시 행 잠금(리뷰 I1, N1: no key update — 이 도시를 FK로 가리키는 다른 표의 삽입은 막지 않는다): 같은 도시의 편집끼리·compute_record와 차례로 — 대소문자 쌍둥이·교착 방지(delete_kind는 이미 잡음, 재진입 무해).
  perform 1 from public.cities where id = p_city for no key update;
  -- 계산 중이면 막는다(리뷰 (1)): compute_targets를 읽은 뒤 엔진이 도는 동안 바꾸면 compute_record가 옛/지운 bid로 센 링크를 넣는다.
  -- 3시간 넘게 queued/running인 run은 죽은 러너로 보고 막지 않는다.
  if exists (select 1 from public.compute_runs
              where status in ('queued', 'running') and requested_at > now() - interval '3 hours') then
    raise exception 'compute_running';
  end if;
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  -- 'M-' ⇔ 메인. 메인은 'M-' 뒤에 이름이 있어야 하고 'M-M-'은 안 된다(리뷰 M4 — txt 이름 {bid에서 M- 뗀}.txt가 비거나 다른 bid와 겹침).
  -- 같은 이름 = 아무것도 안 함 — 규칙 검사보다 먼저(리뷰 N2: 규칙 전에 생긴 'M-M-…' 이름을 그대로 저장해도 오류 없이)
  if p_new_bid = p_bid then
    return public.app_boundary_row(p_city, p_bid);
  end if;
  if (p_new_bid like 'M-%') <> (v_row.kind = 'main') or p_new_bid = 'M-' or p_new_bid like 'M-M-%' then
    raise exception 'bad_request';
  end if;
  -- 대소문자만 다른 이름도 겹침으로 본다 — txt 파일({bid}.txt)은 대소문자를 안 가린다(Drive 대조·Windows 디스크).
  -- 자기 자신과는 겹쳐도 된다(대소문자만 바꾸기).
  if exists (select 1 from public.boundaries where city_id = p_city and lower(bid) = lower(p_new_bid) and bid <> p_bid) then
    raise exception 'conflict';
  end if;

  update public.boundaries set bid = p_new_bid, api_at = now() where city_id = p_city and bid = p_bid;
  update public.counted_links set bid = p_new_bid where city_id = p_city and bid = p_bid;
  update public.assign_runs as r
     set items = (select jsonb_agg(case when t.e ->> 'bid' = p_bid then jsonb_set(t.e, '{bid}', to_jsonb(p_new_bid)) else t.e end
                                   order by t.o)
                    from jsonb_array_elements(r.items) with ordinality as t(e, o)),
         prev = case when r.prev ? p_bid then (r.prev - p_bid) || jsonb_build_object(p_new_bid, r.prev -> p_bid) else r.prev end
   where r.city_id = p_city
     and (r.prev ? p_bid or exists (select 1 from jsonb_array_elements(r.items) as e where e ->> 'bid' = p_bid));

  return public.app_boundary_row(p_city, p_new_bid);
end;
$$;

revoke all on function public.boundary_purge(bigint, text[]) from public, anon, authenticated, service_role;
revoke all on function public.app_boundary_delete(text, bigint, jsonb) from public, anon, authenticated;
revoke all on function public.app_boundary_delete_kind(text, bigint, text, text) from public, anon, authenticated;
revoke all on function public.app_boundary_rename(text, bigint, text, text) from public, anon, authenticated;
grant execute on function public.app_boundary_delete(text, bigint, jsonb) to service_role;
grant execute on function public.app_boundary_delete_kind(text, bigint, text, text) to service_role;
grant execute on function public.app_boundary_rename(text, bigint, text, text) to service_role;
