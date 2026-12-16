-- 178차(사용자 2026-12-02 「업로더에 수동 완료 처리하기로 바꿔주고 그 안에서 이번 조사 db 결과로 바운더리 진행상황이 어떻게 바뀌는 지 보여주고
-- 드롭다운메뉴에서 진행예정, 진행중, 진행완료로 수정할 수 있게 해줘, 날짜도 수정할 수 있게」): 업로더 v42(p_others = true)는 이번 rst의
-- 바운더리를 완료된 것까지(자동 완료를 되돌릴 수 있게) 시작일·완료일과 함께 받는다. p_others가 없으면(v41 이하) 예전 그대로(끝난 것 뺌).
-- 되돌리기: 20261202000100의 함수 본문을 다시 실행.
create or replace function public.app_uploader_boundaries_bids(p_actor text, p_bids text[], p_today date, p_others boolean default false)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me jsonb;
  v_admin boolean;
begin
  v_me := public.app_me(p_actor);
  v_admin := public.is_admin(p_actor);
  if p_bids is null then
    raise exception 'bad_request';
  end if;
  return jsonb_build_object(
    'me', v_me,
    'today', p_today,
    'boundaries', coalesce(
      (select jsonb_agg(jsonb_build_object('city_id', b.city_id, 'city', c.name, 'bid', b.bid, 'kind', b.kind, 'assignee', b.assignee,
                                           'status', b.status, 'field', b.assignee_field, 'field_done', b.field_done, 'video_done', b.video_done,
                                           'start_date', b.start_date, 'end_date', b.end_date,
                                           'mine', v_admin or b.assignee is not distinct from p_actor)
                         order by c.id, b.bid collate "C")
         from public.v_boundaries as b
         join public.cities as c on c.id = b.city_id
        where b.bid = any(p_bids) and (v_admin or coalesce(p_others, false) or b.assignee is not distinct from p_actor)
          and (coalesce(p_others, false) or b.status <> '완료')),
      '[]'::jsonb));
end;
$$;
