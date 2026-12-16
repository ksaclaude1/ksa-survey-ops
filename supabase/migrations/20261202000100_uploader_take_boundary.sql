-- 178차(사용자 2026-12-02 「바운더리가 나한테 배정되어 있는게 아닌 바운더리 rst파일이 인식되면 조사자 이름을 업로더에서 바꿀 수 있게 해줘,
-- 바운더리 현황에서도 바뀌게」):
-- 1) app_uploader_boundaries_bids에 p_others — true(업로더 v38)면 남의 담당·미배정 바운더리도 돌려준다(mine = false).
--    빼면(v37 이하) 예전과 같다: 내 담당만(관리자는 전부). 끝난 것은 늘 뺀다.
-- 2) app_uploader_take — 업로드한 rst의 바운더리 담당자를 나(활성 조사자)로 바꾼다. 끝난 바운더리는 안 바꾼다.
--    app_set_assignee처럼 week = null(손으로 바꾼 행은 주차 계획에서 빠짐). 현황은 v_boundaries를 읽으니 바로 바뀐다.
-- 되돌리기: drop function app_uploader_take(text, bigint, text); 그리고 20261124000500 app_uploader_boundaries_bids 3인자판 다시 만들기.

drop function public.app_uploader_boundaries_bids(text, text[], date);

create function public.app_uploader_boundaries_bids(p_actor text, p_bids text[], p_today date, p_others boolean default false)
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
                                           'mine', v_admin or b.assignee is not distinct from p_actor)
                         order by c.id, b.bid collate "C")
         from public.v_boundaries as b
         join public.cities as c on c.id = b.city_id
        where b.bid = any(p_bids) and (v_admin or coalesce(p_others, false) or b.assignee is not distinct from p_actor)
          and b.status <> '완료'),
      '[]'::jsonb));
end;
$$;

create function public.app_uploader_take(p_actor text, p_city bigint, p_bid text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_surveyor(p_actor) then -- 활성 조사자만 담당이 될 수 있다(관리자 전용 계정은 웹 현황에서 배정)
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.v_boundaries where city_id = p_city and bid = p_bid) then
    raise exception 'not_found';
  end if;
  if exists (select 1 from public.v_boundaries where city_id = p_city and bid = p_bid and status = '완료') then
    raise exception 'bad_request';
  end if;
  update public.boundaries set assignee = p_actor, week = null
   where city_id = p_city and bid = p_bid and assignee is distinct from p_actor;
  return public.app_boundary_row(p_city, p_bid);
end;
$$;

revoke all on function public.app_uploader_boundaries_bids(text, text[], date, boolean) from public, anon, authenticated;
grant execute on function public.app_uploader_boundaries_bids(text, text[], date, boolean) to service_role;
revoke all on function public.app_uploader_take(text, bigint, text) from public, anon, authenticated;
grant execute on function public.app_uploader_take(text, bigint, text) to service_role;
