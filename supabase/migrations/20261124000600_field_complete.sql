-- 114차(사용자 2026-11-24):
-- 「현장 조사자들도 완료 되면 완료 처리해주고, 현장 완료도 체크 해줘. 영상 조사 현황에서 영상 조사 완료하면 바운더리 따로 완료처리
--   추가로 하지 말고 그냥 완료 표시만 해줘.」 · 「지금까지 현장완료 체크된 것도 다 완료 쳐줘」
-- 1) 현장 조사자 바운더리도 남들과 같은 규칙으로 완료된다 — 계산(엔진)이 더는 「완료 → 진행중」으로 내리지 않는다(engine/compute_city.py).
--    완료는 자동(status_auto)·사람(현황 상태 고르기·업로더 창·시트) 어느 길이든 같은 상태 열을 쓰므로, 현장 완료 체크는 트리거 하나가 맡는다:
--    현장 조사자 바운더리가 「완료」가 되는 순간(완료 아님 → 완료) 아직 [현장 완료]가 아니면 체크 — 그 날 = 완료일(eff_end), 누가 =
--    사람 완료면 고른 사람(manual_by), 자동 완료면 '자동'. 완료 = 현장 일도 끝났다는 뜻이라 field_done_manual_off(자동 체크 막음)도 푼다.
--    완료 전 [현장 완료] 자동 체크(compute_field_check — 다른 곳으로 넘어감)·완료일 ↔ 현장 완료일 묶음(boundaries_zz_field_end_sync)은 그대로.
--    완료일만 넣은 현장 조사자 바운더리가 「진행중」인 것(date_status, 102차)도 그대로 — 완료는 상태로만.
-- 2) 업로더 창 [바운더리 완료]: 현장 조사자 바운더리도 그 날로 사람 완료(app_complete_on) — 트리거가 [현장 완료]도 체크한다.
-- 3) 영상 조사 완료는 바운더리를 건드리지 않는다(웹 video.js가 묻지 않고 set_video_done만 — DB는 원래 그랬다).
-- 4) 한 번 고치기: 지금 [현장 완료]인데 완료 아닌 바운더리 → 현장 완료 날(리야드, 없으면 오늘)로 사람 완료(app_complete_on과 같은 열).
--    manual_done_on = 그 날이라 계산의 늦은 완료 따라잡기(compute_late_manual_days, 업로드·계산 때 rst 보관 7일 창)가 그 날 남은 링크를
--    담당자 몫으로 센다 — 7일보다 옛 날은 다시 세지 않는다(상태·완료일만). 다시 돌려도 같다(이미 완료면 안 건드림).
-- 함수는 마지막 정의(20261107000200_rk4_field.sql app_boundaries_finish)를 그대로 복사해 필요한 곳만 바꿨다.

-- 1) 완료되면 [현장 완료]. BEFORE 트리거는 이름 순 — boundaries_zz_field_end_sync(완료일이 바뀌면 현장 완료를 '자동'으로 켬) 뒤에 돌아
--    완료로 켠 것의 누가·언제를 여기서 정한다.
create function public.boundaries_zzz_field_on_complete() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_day date;
begin
  if not public.field_user(new.assignee) or public.eff_status(new) <> '완료'
     or (tg_op = 'UPDATE' and (old.field_done or public.eff_status(old) = '완료')) then
    return new;
  end if;
  v_day := coalesce(public.eff_end(new), (now() at time zone 'Asia/Riyadh')::date);
  new.field_done := true;
  new.field_done_at := (v_day + time '12:00') at time zone 'Asia/Riyadh';
  new.field_done_by := case when public.status_manual_wins(new) and new.status_manual = '완료'
                            then coalesce(new.manual_by, '자동') else '자동' end;
  new.field_done_manual_off := false;
  return new;
end;
$$;

create trigger boundaries_zzz_field_on_complete
  before insert or update on public.boundaries
  for each row execute function public.boundaries_zzz_field_on_complete();

-- 2) 20261107000200 app_boundaries_finish 본문 + 현장 조사자 바운더리도 app_complete_on(현장 완료는 트리거).
create or replace function public.app_boundaries_finish(p_actor text, p_city bigint, p_bids text[], p_day date, p_today date,
                                                        p_video boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bid text;
  v_row public.boundaries;
  v_done text[] := '{}';
  v_failed jsonb := '[]'::jsonb;
  v_video text[] := '{}';
  v_video_failed jsonb := '[]'::jsonb;
begin
  if p_bids is null or cardinality(p_bids) = 0 or cardinality(p_bids) > 500 or p_day is null or p_today is null
     or p_day > p_today or p_day < p_today - 7 then
    raise exception 'bad_request';
  end if;
  perform public.app_me(p_actor); -- 활성 사용자가 아니면 not_found
  for v_bid in select distinct x from unnest(p_bids) as x order by x loop
    begin
      select * into v_row from public.boundaries where city_id = p_city and bid = v_bid;
      if not found then
        raise exception 'not_found';
      end if;
      perform public.app_complete_on(p_actor, p_city, v_bid, p_day, p_today); -- 114차: 현장 조사자 바운더리도(현장 완료는 트리거)
      v_done := array_append(v_done, v_bid);
    exception when others then -- 이 바운더리만 되돌리고 계속(블록 안 쓰기는 저장점으로 되돌아간다)
      v_failed := v_failed || jsonb_build_object('bid', v_bid, 'error',
        case when sqlerrm in ('forbidden', 'not_found', 'bad_request') then sqlerrm else 'internal' end);
      continue;
    end;
    if p_video and not public.is_field(v_row.assignee) and v_row.field_done and not v_row.video_done then
      begin
        perform public.app_set_video_done(p_actor, p_city, v_bid, true, p_day, p_today);
        v_video := array_append(v_video, v_bid);
      exception when others then
        v_video_failed := v_video_failed || jsonb_build_object('bid', v_bid, 'error',
          case when sqlerrm in ('forbidden', 'not_found', 'bad_request') then sqlerrm else 'internal' end);
      end;
    end if;
  end loop;
  return jsonb_build_object('done', to_jsonb(v_done), 'failed', v_failed, 'video', to_jsonb(v_video), 'video_failed', v_video_failed);
end;
$$;

-- 4) 한 번 고치기(다시 돌려도 같음): [현장 완료]인데 완료 아닌 바운더리 → 현장 완료 날로 사람 완료.
--    app_set_status '완료'와 같은 열: 상태 '완료'(누가 = 현장 완료 체크한 사람) + 빈 완료일·시작일을 그 날로(채움 표시) +
--    manual_done_on(app_complete_on — 그 날이 사람 완료일). now()는 한 문장 안에서 같아 manual_done_on_at = status_manual_at.
with x as (
  select b.city_id, b.bid,
         greatest(coalesce((b.field_done_at at time zone 'Asia/Riyadh')::date, (now() at time zone 'Asia/Riyadh')::date),
                  coalesce(public.eff_start(b), '-infinity'::date)) as d, -- 시작일보다 앞 완료일은 안 만든다
         public.eff_end(b) is null as fill_end,
         public.eff_start(b) is null as fill_start
    from public.boundaries as b
   where b.field_done and public.eff_status(b) <> '완료'
)
update public.boundaries as b set
    status_manual = '완료',
    status_manual_at = now(),
    manual_by = b.field_done_by,
    manual_at = now(),
    end_manual = case when x.fill_end then x.d else b.end_manual end,
    end_manual_at = case when x.fill_end then now() else b.end_manual_at end,
    start_manual = case when x.fill_start then x.d else b.start_manual end,
    start_manual_at = case when x.fill_start then now() else b.start_manual_at end,
    done_filled_end = b.done_filled_end or x.fill_end,
    done_filled_start = b.done_filled_start or x.fill_start,
    manual_done_on = x.d,
    manual_done_on_at = now()
  from x
 where b.city_id = x.city_id and b.bid = x.bid;
