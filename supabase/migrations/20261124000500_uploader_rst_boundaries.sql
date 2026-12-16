-- 113차(사용자 2026-11-24 「조사Db업로드 할 때 바운더리 수동 체크 할 때 모든 도시, 모든 바운더리를 체크하게 하지말고 자동으로 인식되는 rst만 체크할 수 있게 해줘」):
-- 업로더 창 [바운더리 완료] 목록을 이번에 올릴 rst에서 알아본 bid로만. 도시를 몰라도 되게 모든 도시에서 bid가 같은 것(대소문자 그대로)을 찾는다 —
-- 요청 한 번(할당량). 고를 수 있는 것은 app_uploader_boundaries와 같다: 내 담당(관리자는 전부), 끝난 것 빼고.
create function public.app_uploader_boundaries_bids(p_actor text, p_bids text[], p_today date)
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
                                           'status', b.status, 'field', b.assignee_field, 'field_done', b.field_done, 'video_done', b.video_done)
                         order by c.id, b.bid collate "C")
         from public.v_boundaries as b
         join public.cities as c on c.id = b.city_id
        where b.bid = any(p_bids) and (v_admin or b.assignee = p_actor)
          and b.status <> '완료'),
      '[]'::jsonb));
end;
$$;

revoke all on function public.app_uploader_boundaries_bids(text, text[], date) from public, anon, authenticated;
grant execute on function public.app_uploader_boundaries_bids(text, text[], date) to service_role;
