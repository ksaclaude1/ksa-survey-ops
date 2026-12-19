-- 12-19 비서 묶음 작업 submission_delete — 조사DB 삭제(설계 docs/superpowers/specs/2026-12-19-bot-full-control-design.md §6.7, §6.3):
-- 그날(D) 한 조사자(X)의 기록을 대시보드 숫자가 처음부터 안 올린 것처럼 되게 지운다. Drive(휴지통)·계산 요청은 telegram 함수가 한다.
-- 순서는 업로드 이름 바꾸기(20261116000800)와 같다: begin(확인 + 같은 잠금 upload_rename_locks) → Drive → bot_submission_delete(한 트랜잭션).
--
-- 다시 쌓을 바운더리(대상)는 계산 시각이 아니라 데이터로 고른다(status_auto_at은 계산이 돈 시각 — 늦게 돈 D-1 계산의 상태까지 지운다):
--   X가 D에 센 링크(counted_links, 어떤 이유든)의 바운더리 ∪ 그 도시들에서 자동 날짜(done_auto_day·start_auto·end_auto)가 D 이후이거나
--   계산이 켠 현장 완료(field_done_by '자동')의 날(리야드)이 D 이후인 바운더리. D 전에 이미 완료된(status_auto 완료, 완료 날 < D 또는 모름)
--   바운더리는 뺀다 — 그날부터 동결이라 X도 뒤 날짜도 바꿀 수 없었고, 되돌리면 완료가 사라진다.
-- 대상은 자동 칸을 되돌리고(admin_recompute_reset 20261124000100 53~62행과 같은 칸 — 완료는 늘, 시작일은 D 이후인 것만, 사람 값·done_filled_*는 그대로)
-- compute_rebuild(20261219000300)에 (도시, D, bid)를 넣는다 → D 계산(compute.yml --replay-forward)이 그날 증거가 없어도 앞 날까지 센
-- 링크로 다시 쌓고, 뒤 날짜는 replay가 다시 돈다.
-- 되돌리기(bot_submission_restore, 7일 안 = 다시 계산 창): 백업한 기록을 다시 넣고 같은 규칙으로 되돌린 뒤 다시 계산.
-- 계산이 대기·도는 중이면 begin·delete·restore 모두 거절(compute_running).
-- 알려진 한계: 사람 값과 자동 값은 시각으로 겨룬다(status_manual_wins 등). 다시 계산이 자동 시각을 now()로 찍으므로 지금 이기는 사람 값이
-- 다시 계산 뒤 질 수 있다 — 고치지 않고 미리보기에 그 바운더리를 보여 준다(컨트롤러 결정).

-- 대상 바운더리(내부용 — 권한 없음)
create function public.bot_submission_targets(p_day date, p_name text)
returns table (city_id bigint, bid text) language sql stable security definer set search_path = public as $$
  with c as (select u.city_id from public.upload_city u where u.day = p_day and u.name = p_name
             union select k.city_id from public.counted_links k where k.first_day = p_day and k.name = p_name),
  t as (select k.city_id, k.bid from public.counted_links k where k.first_day = p_day and k.name = p_name
        union
        select b.city_id, b.bid from public.boundaries b join c on c.city_id = b.city_id
         where b.done_auto_day >= p_day or b.start_auto >= p_day or b.end_auto >= p_day
            or (b.field_done_by = '자동' and (b.field_done_at at time zone 'Asia/Riyadh')::date >= p_day))
  select t.city_id, t.bid from t join public.boundaries b on b.city_id = t.city_id and b.bid = t.bid
   where not (b.status_auto = '완료' and coalesce(b.done_auto_day < p_day, true));
$$;

-- 계산이 대기·도는 중인가(20261105001800 boundary_edit과 같은 막기 — 3시간 넘은 것은 죽은 러너로 본다). 도는 계산이 이미 받은 X의 rst를
-- 되돌린 뒤에 다시 쓰거나(상태는 올리기만) 다시 쌓기 목록을 먼저 읽어 가 버리면 숫자가 어긋난다.
create function public.bot_compute_busy()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.compute_runs where status in ('queued', 'running') and requested_at > now() - interval '3 hours');
$$;

-- 대상(p_t = [{city_id, bid}])의 자동 칸 되돌리기 + 다시 쌓기 목록 + 그 바운더리의 D 이후 날짜별 기록 지우기(내부용). 되돌린 바운더리 수.
-- 완료(done_auto_day·end_auto)는 늘 지운다: D 전에 끝난 바운더리는 대상이 아니라, 대상의 완료는 D 이후 계산이 정한 것이다 — 148차 자동 완료는
-- 완료일이 앞 날(마지막 조사한 날)이라 「D 이후」만 지우면 진행중 + 자동 완료일로 남고 date_status가 완료로 읽는다. 지운 칸의 _at만 비운다
-- (남기는 값의 시각은 그대로 — 사람 값과 겨루는 시각, status_manual_wins 등).
create function public.bot_submission_reset(p_day date, p_t jsonb)
returns int language plpgsql security definer set search_path = public as $$
declare
  v_n int;
begin
  update public.boundaries b set
      status_auto = '진행예정',
      status_auto_at = case when b.status_auto is distinct from '진행예정' then null else b.status_auto_at end,
      done_m = 0, done_rk4_m = 0, rk4_total_m = null,
      done_m_at = case when b.done_m is distinct from 0 or b.done_rk4_m is distinct from 0 then null else b.done_m_at end,
      done_auto_day = null,
      manual_rk4_day = case when b.manual_rk4_day >= p_day then null else b.manual_rk4_day end, -- D 전 것을 지우면 늦은 완료 따라잡기가 옛 날을 다시 돈다
      start_auto = case when b.start_auto >= p_day then null else b.start_auto end,
      start_auto_at = case when b.start_auto >= p_day then null else b.start_auto_at end,
      start_flag = case when b.start_auto >= p_day then null else b.start_flag end,
      end_auto = null, end_auto_at = null, end_flag = null,
      field_done = case when x.auto_field then false else b.field_done end,
      field_done_at = case when x.auto_field then null else b.field_done_at end,
      field_done_by = case when x.auto_field then null else b.field_done_by end
    -- 계산이 켠 현장 완료: 그 날이 D 이후이거나, D 이후 자동 완료로 켜진 것(트리거가 현장 완료일을 완료일 = 앞 날로 고쳐 씀)
    from (select t.city_id, t.bid,
                 (b2.field_done_by = '자동' and ((b2.field_done_at at time zone 'Asia/Riyadh')::date >= p_day or b2.done_auto_day >= p_day)) is true as auto_field
            from jsonb_to_recordset(p_t) as t(city_id bigint, bid text)
            join public.boundaries b2 on b2.city_id = t.city_id and b2.bid = t.bid) x
   where b.city_id = x.city_id and b.bid = x.bid;
  get diagnostics v_n = row_count;
  insert into public.compute_rebuild (city_id, day, bid)
  select t.city_id, p_day, t.bid from jsonb_to_recordset(p_t) as t(city_id bigint, bid text) on conflict do nothing;
  delete from public.boundary_days d using jsonb_to_recordset(p_t) as t(city_id bigint, bid text)
   where d.city_id = t.city_id and d.bid = t.bid and d.day >= p_day;
  return v_n;
end;
$$;

create function public.bot_submission_too_old(p_day date)
returns boolean language sql stable as $$
  -- app_compute_request가 받는 날(리야드 오늘까지 7일) 밖 — 다시 계산이 안 된다
  select p_day is null or p_day < (now() at time zone 'Asia/Riyadh')::date - 6 or p_day > (now() at time zone 'Asia/Riyadh')::date;
$$;

create function public.bot_submission_plan(p_day date, p_name text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'submission', (select to_jsonb(s) from public.submissions s where s.day = p_day and s.name = p_name),
    'cities', coalesce((select jsonb_agg(c.id order by c.id) from (
        select u.city_id as id from public.upload_city u where u.day = p_day and u.name = p_name
        union select k.city_id from public.counted_links k where k.first_day = p_day and k.name = p_name and k.reason <> 'done') c), '[]'::jsonb),
    'counted_links', (select count(*)::int from public.counted_links k where k.first_day = p_day and k.name = p_name and k.reason <> 'done'),
    'etc_merged', exists (select 1 from public.etc_merges e where e.day = p_day and e.status = '완료'),
    'iwizard', coalesce((select jsonb_agg(r.id order by r.id) from public.iwizard_requests r
        where r.status not in ('failed', 'cancelled')
          and ((r.day = p_day and p_name = any (r.names))
               or exists (select 1 from jsonb_array_elements(r.more) e where (e->>'day')::date = p_day and coalesce(e->'names', '[]'::jsonb) ? p_name))), '[]'::jsonb),
    'too_old', public.bot_submission_too_old(p_day),
    'computing', public.bot_compute_busy(),
    -- human = 지금 사람 값이 이김(상태·시작일·완료일) — 다시 계산이 자동 시각을 now()로 찍어 뒤집힐 수 있다(알려진 한계, 미리보기에 보임)
    'boundaries', coalesce((select jsonb_agg(jsonb_build_object('city_id', b.city_id, 'bid', b.bid, 'status_auto', b.status_auto,
                                     'done_auto_day', b.done_auto_day, 'start_auto', b.start_auto, 'end_auto', b.end_auto,
                                     'human', public.status_manual_wins(b) or (b.start_manual is not null and public.start_manual_wins(b))
                                              or ((b.end_manual is not null or b.end_cleared) and public.end_manual_wins(b)))
                                   order by b.city_id, b.bid collate "C")
        from public.bot_submission_targets(p_day, p_name) t join public.boundaries b on b.city_id = t.city_id and b.bid = t.bid), '[]'::jsonb));
$$;

create function public.bot_submission_begin(p_actor text, p_day date, p_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v jsonb;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  v := public.bot_submission_plan(p_day, p_name);
  if (v->>'too_old')::boolean then
    raise exception 'bad_request';
  end if;
  if v->'submission' = 'null'::jsonb and (v->>'counted_links')::int = 0 and jsonb_array_length(v->'cities') = 0 then
    raise exception 'not_found';
  end if;
  if (v->>'computing')::boolean then
    raise exception 'compute_running';
  end if;
  delete from public.upload_rename_locks where at < now() - interval '5 minutes';
  insert into public.upload_rename_locks (day, name) values (p_day, p_name); -- 이름 바꾸기와 서로 막힌다
  return v;
exception when unique_violation then
  raise exception 'conflict';
end;
$$;

create function public.bot_submission_end(p_day date, p_name text)
returns void language sql security definer set search_path = public as $$
  delete from public.upload_rename_locks where day = p_day and name = p_name;
$$;

create function public.bot_submission_delete(p_change bigint, p_actor text, p_day date, p_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_t jsonb;
  v_s int;
  v_u int;
  v_c int;
  v_b int;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if public.bot_submission_too_old(p_day) then
    raise exception 'bad_request';
  end if;
  if not exists (select 1 from public.bot_changes where id = p_change) then
    raise exception 'not_found';
  end if;
  if public.bot_compute_busy() then
    raise exception 'compute_running'; -- begin 뒤 Drive를 옮기는 사이에 계산이 시작됨 — Edge가 Drive를 되살린다
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('city_id', t.city_id, 'bid', t.bid) order by t.city_id, t.bid collate "C"), '[]'::jsonb)
    into v_t from public.bot_submission_targets(p_day, p_name) t; -- 센 링크를 지우기 전에 고른다
  -- 1) 백업(되돌리기·기록용)
  insert into public.bot_change_rows (change_id, seq, tbl, op, pk, old_row)
  select p_change, row_number() over (), x.tbl, x.op, x.pk, x.old_row from (
    select 'submissions' as tbl, 'delete' as op, jsonb_build_object('day', s.day, 'name', s.name) as pk, to_jsonb(s) as old_row
      from public.submissions s where s.day = p_day and s.name = p_name
    union all
    select 'upload_city', 'delete', jsonb_build_object('name', u.name, 'day', u.day), to_jsonb(u)
      from public.upload_city u where u.day = p_day and u.name = p_name
    union all
    select 'counted_links', 'delete', jsonb_build_object('city_id', k.city_id, 'kind', k.kind, 'link_idx', k.link_idx), to_jsonb(k)
      from public.counted_links k where k.first_day = p_day and k.name = p_name and k.reason <> 'done'
    union all
    select 'boundaries', 'update', jsonb_build_object('city_id', b.city_id, 'bid', b.bid), to_jsonb(b)
      from public.boundaries b join jsonb_to_recordset(v_t) as t(city_id bigint, bid text) on t.city_id = b.city_id and t.bid = b.bid
    union all
    select 'boundary_days', 'delete', jsonb_build_object('city_id', d.city_id, 'day', d.day, 'bid', d.bid), to_jsonb(d)
      from public.boundary_days d join jsonb_to_recordset(v_t) as t(city_id bigint, bid text) on t.city_id = d.city_id and t.bid = d.bid
     where d.day >= p_day) x;
  -- 2) 지우기
  delete from public.submissions where day = p_day and name = p_name;
  get diagnostics v_s = row_count;
  delete from public.upload_city where day = p_day and name = p_name;
  get diagnostics v_u = row_count;
  delete from public.counted_links where first_day = p_day and name = p_name and reason <> 'done';
  get diagnostics v_c = row_count;
  -- 3)·4) 자동 칸 되돌리기 + 다시 쌓기 목록 + 날짜별 기록
  v_b := public.bot_submission_reset(p_day, v_t);
  -- 5) 잠금 풀기
  delete from public.upload_rename_locks where day = p_day and name = p_name;
  return jsonb_build_object('submissions', v_s, 'upload_city', v_u, 'counted_links', v_c, 'boundaries', v_b,
                            'bids', coalesce((select jsonb_agg(e->>'bid') from jsonb_array_elements(v_t) e), '[]'::jsonb));
end;
$$;

create function public.bot_submission_restore(p_change bigint, p_actor text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_day date;
  v_name text;
  v_t jsonb;
  v_s int;
  v_u int;
  v_c int;
  v_b int;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select (c.detail->>'day')::date, c.detail->>'name' into v_day, v_name
    from public.bot_changes c where c.id = p_change and c.status = 'executed' and c.detail->>'_tool' = 'submission_delete';
  if v_day is null or v_name is null then
    raise exception 'not_found';
  end if;
  if public.bot_submission_too_old(v_day) then
    raise exception 'bad_request'; -- 7일 지남 — 다시 계산이 안 된다
  end if;
  if public.bot_compute_busy() then
    raise exception 'compute_running';
  end if;
  delete from public.upload_rename_locks where at < now() - interval '5 minutes';
  if exists (select 1 from public.submissions where day = v_day and name = v_name)
     or exists (select 1 from public.upload_city where day = v_day and name = v_name)
     or exists (select 1 from public.upload_rename_locks where day = v_day and name = v_name) then
    raise exception 'conflict'; -- 같은 날·같은 이름이 새로 올라왔거나 이름 바꾸기·삭제 중
  end if;
  insert into public.submissions
  select (jsonb_populate_record(null::public.submissions, r.old_row)).* from public.bot_change_rows r
   where r.change_id = p_change and r.tbl = 'submissions';
  get diagnostics v_s = row_count;
  insert into public.upload_city
  select (jsonb_populate_record(null::public.upload_city, r.old_row)).* from public.bot_change_rows r
   where r.change_id = p_change and r.tbl = 'upload_city';
  get diagnostics v_u = row_count;
  -- 그날 센 링크는 다시 계산이 다시 쓴다 — 그새 다른 사람 몫으로 센 링크는 그대로 둔다
  insert into public.counted_links
  select (jsonb_populate_record(null::public.counted_links, r.old_row)).* from public.bot_change_rows r
   where r.change_id = p_change and r.tbl = 'counted_links'
  on conflict do nothing;
  get diagnostics v_c = row_count;
  select coalesce(jsonb_agg(jsonb_build_object('city_id', t.city_id, 'bid', t.bid)), '[]'::jsonb)
    into v_t from public.bot_submission_targets(v_day, v_name) t;
  v_b := public.bot_submission_reset(v_day, v_t);
  return jsonb_build_object('day', v_day, 'name', v_name, 'submissions', v_s, 'upload_city', v_u, 'counted_links', v_c, 'boundaries', v_b);
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_compute_busy()', 'bot_submission_targets(date,text)', 'bot_submission_reset(date,jsonb)', 'bot_submission_too_old(date)',
                           'bot_submission_plan(date,text)', 'bot_submission_begin(text,date,text)', 'bot_submission_end(date,text)',
                           'bot_submission_delete(bigint,text,date,text)', 'bot_submission_restore(bigint,text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['bot_submission_plan(date,text)', 'bot_submission_begin(text,date,text)', 'bot_submission_end(date,text)',
                           'bot_submission_delete(bigint,text,date,text)', 'bot_submission_restore(bigint,text)'] loop
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
