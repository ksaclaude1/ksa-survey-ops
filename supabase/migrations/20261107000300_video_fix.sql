-- 38차 (사용자 2026-11-07): "현장 조사자 바운더리를 미배정으로 바꿔도 영상 조사에 그대로 남아있어" + 영상 조사 현황 삭제.
-- · 담당이 바뀌면(미배정·다른 사람 — 웹 고르기·편집 일괄·자동 배분·시트 가져오기 등 어느 길이든) 현장 완료를 푼다: DB 트리거 한 곳.
--   메모(video_note*)·영상 조사 완료(video_done*)는 그대로. field_done_manual_off도 푼다 — 사람이 끈 것은 앞 담당자 일이고,
--   새 담당자(현장 조사자)는 다시 자동 체크될 수 있어야 한다.
-- · 한 번 고치기: 담당이 없거나 현장 조사자가 아닌데 현장 완료인 것(트리거 전 37차에 담당을 바꾼 것)을 푼다.
-- · 영상 조사 삭제(app_video_remove): 관리자 또는 담당 조사자(영상 조사 완료와 같은 권한). 현장 완료를 풀고(사람이 뺐으니
--   field_done_manual_off — 자동 체크가 다시 넣지 않는다, 비고에서 사람이 다시 체크할 수는 있다) 메모·영상 조사 완료를 지운다.
-- 다시 돌려도 된다(테스트가 한 번 고치기를 다시 돌린다).

create or replace function public.boundaries_assignee_resets_field() returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.field_done := false;
  new.field_done_at := null;
  new.field_done_by := null;
  new.field_done_manual_off := false;
  return new;
end;
$$;

drop trigger if exists boundaries_assignee_resets_field on public.boundaries;
create trigger boundaries_assignee_resets_field
  before update of assignee on public.boundaries
  for each row when (new.assignee is distinct from old.assignee)
  execute function public.boundaries_assignee_resets_field();

update public.boundaries set field_done = false, field_done_at = null, field_done_by = null
 where field_done and not public.is_field(assignee);

create or replace function public.app_video_remove(p_actor text, p_city bigint, p_bid text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
begin
  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee is not distinct from p_actor) then
    raise exception 'forbidden';
  end if;
  update public.boundaries set
      field_done = false, field_done_at = null, field_done_by = null, field_done_manual_off = true,
      video_note = null, video_note_by = null, video_note_at = null,
      video_done = false, video_done_at = null, video_done_by = null
    where city_id = p_city and bid = p_bid;
  return public.app_boundary_row(p_city, p_bid);
end;
$$;

revoke all on function public.boundaries_assignee_resets_field() from public, anon, authenticated;
revoke all on function public.app_video_remove(text, bigint, text) from public, anon, authenticated;
grant execute on function public.app_video_remove(text, bigint, text) to service_role;
