-- 172차 열람자 넓히기(사용자 11-29 「열람자들이 일일 조사 계획, 조사 DB/shp 내려받기 등 데이터를 수정하는 거 빼고는 다 권한 줘」):
-- 보기만 하는 것은 열람자도 — 실패 로그, ETC 병합·통제정보의 오류 이유. (계획 보기는 Edge assign_plan이 본다.)

-- 20261128000200 app_failure_log — 관리자 → 열람자(관리자 포함)
create or replace function public.app_failure_log(p_actor text, p_days int)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  since timestamptz := now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 365)));
begin
  if public.is_viewer(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return coalesce((select jsonb_agg(x order by x->>'at' desc) from (
    select to_jsonb(t) x from (
      select coalesce(updated_at, created_at) at, 'iWizard' source,
             format('#%s · %s · %s · %s', id, day, array_to_string(names, ', '), case status when 'failed' then '실패' else '확인 필요' end || coalesce(' (' || stage || ')', '')) title,
             error message, detail
        from public.iwizard_requests where status in ('failed', 'needs_review') and coalesce(updated_at, created_at) >= since
      union all
      select coalesce(finished_at, requested_at), '계산', format('%s · %s', day, coalesce(reason, '')), error, null
        from public.compute_runs where status = 'failed' and coalesce(finished_at, requested_at) >= since
      union all
      select coalesce(finished_at, requested_at), 'ETC 병합', day::text, error, null
        from public.etc_merges where status = '실패' and coalesce(finished_at, requested_at) >= since
      union all
      select coalesce(finished_at, requested_at), '통제정보', day::text, error, null
        from public.control_info_runs where status = '실패' and coalesce(finished_at, requested_at) >= since
      union all
      select at, 'API 웹훅', format('%s · HTTP %s', coalesce(event, ''), coalesce(status::text, '-')), error, null
        from public.api_webhook_log where error is not null and at >= since
    ) t order by t.at desc limit 300
  ) s), '[]'::jsonb);
end;
$$;

-- 20261125000100 app_etc_merge_status — 오류 이유를 열람자에게도
create or replace function public.app_etc_merge_status(p_actor text, p_day date)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me jsonb;
  v_row public.etc_merges;
begin
  v_me := public.app_me(p_actor);
  if p_day is null then
    raise exception 'bad_request';
  end if;
  select * into v_row from public.etc_merges where day = p_day;
  if not found then
    return jsonb_build_object('day', p_day, 'status', null, 'all_in', public.etc_day_all_in(p_day));
  end if;
  return jsonb_build_object(
    'day', v_row.day, 'status', v_row.status, 'files', v_row.files, 'size', v_row.size, 'file_name', v_row.file_name,
    'finished_at', v_row.finished_at, 'requested_at', v_row.requested_at, 'started_at', v_row.started_at,
    'seq', v_row.seq, 'all_in', public.etc_day_all_in(p_day),
    'error', case when (v_me->>'is_admin')::boolean or (v_me->>'is_viewer')::boolean then v_row.error end);
end;
$$;

-- 20261107000400 app_control_info_status — 오류 이유를 열람자에게도
create or replace function public.app_control_info_status(p_actor text, p_city bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me jsonb;
  v_last public.control_info;
  v_run public.control_info_runs;
begin
  v_me := public.app_me(p_actor);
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
      'error', case when (v_me->>'is_admin')::boolean or (v_me->>'is_viewer')::boolean or v_run.error = 'PAR 만료' then v_run.error end) end);
end;
$$;
