-- 175차 영상조사 시트 연동 규칙 강화(사용자 11-30 「시작일부터 완료일까지 그 사이 영상이 모두 완료돼야 영상 완료」):
-- 바운더리(조사자 p, 시작일 s, 조사 완료일 e)는 시트에 (p, e) 줄이 `완료`이고, s~e 사이에 있는 p의 시트 줄이 전부 `완료`일 때만.
-- 시트에 줄이 없는 날(휴무 등 — 영상 없음)은 따지지 않는다. p_rows = [{p, d, ok?, c?, w?}] — ok 없으면 완료로 본다(174차 모양).

create or replace function public.app_video_sheet_apply(p_city bigint, p_rows jsonb, p_today date)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_applied text[];
begin
  if p_today is null or jsonb_typeof(coalesce(p_rows, '[]'::jsonb)) <> 'array' then raise exception 'bad_request'; end if;
  with r as (
    select x->>'p' as p, (x->>'d')::date as d,
           case when x->>'ok' in ('true', 'false') then (x->>'ok')::boolean else true end as ok,
           coalesce(case when x->>'c' ~ '^\d{4}-\d{2}-\d{2}$' then (x->>'c')::date end, p_today) as c,
           nullif(left(btrim(coalesce(x->>'w', '')), 30), '') as w
      from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) as x
     where jsonb_typeof(x) = 'object' and coalesce(x->>'p', '') <> '' and x->>'d' ~ '^\d{4}-\d{2}-\d{2}$'
  ), b as (
    select v.bid, v.assignee, coalesce(v.end_date, (v.field_done_at at time zone 'Asia/Riyadh')::date) as e, v.start_date as s
      from public.v_boundaries as v
     where v.city_id = p_city and v.field_done and not v.video_done and public.is_field(v.assignee)
  ), hit as (
    select distinct on (b.bid) b.bid, r.c, r.w
      from b join r on r.p = b.assignee and r.d = b.e and r.ok
     where not exists (select 1 from r as q where q.p = b.assignee and not q.ok
                                              and q.d between least(coalesce(b.s, b.e), b.e) and b.e)
     order by b.bid, r.c
  ), u as (
    update public.boundaries as t
       set video_done = true, video_done_at = hit.c, video_done_by = '영상시트',
           video_note = case when coalesce(t.video_note, '') = '' and hit.w is not null then hit.w else t.video_note end,
           video_note_by = case when coalesce(t.video_note, '') = '' and hit.w is not null then '영상시트' else t.video_note_by end,
           video_note_at = case when coalesce(t.video_note, '') = '' and hit.w is not null then now() else t.video_note_at end
      from hit
     where t.city_id = p_city and t.bid = hit.bid
    returning t.bid
  )
  select coalesce(array_agg(u.bid order by u.bid), '{}') into v_applied from u;
  return jsonb_build_object('applied', to_jsonb(v_applied));
end;
$$;

-- 174차 처음 반영 중 새 규칙에 안 맞는 둘(제다): 말릭1 ZD_016(11-13~17, 13 진행중·14 미착수) · 말릭2 ZD_004(11-14~17, 14 미착수).
-- 연동이 넣은 값(video_done_by·video_note_by = '영상시트')만 되돌린다 — 사람이 바꿨으면 그대로.
do $$
begin
  if exists (select 1 from public.cities where id = 11 and name = '제다') then
    update public.boundaries
       set video_note = case when video_note_by = '영상시트' then null else video_note end,
           video_note_at = case when video_note_by = '영상시트' then null else video_note_at end,
           video_note_by = case when video_note_by = '영상시트' then null else video_note_by end,
           video_done = false, video_done_at = null, video_done_by = null
     where city_id = 11 and bid in ('ZD_016', 'ZD_004') and video_done and video_done_by = '영상시트';
  end if;
end;
$$;
