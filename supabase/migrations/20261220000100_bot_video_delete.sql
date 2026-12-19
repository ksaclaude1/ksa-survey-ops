-- 12-20 비서 묶음 작업 video_delete — 영상조사DB 삭제(설계 docs/superpowers/specs/2026-12-20-video-delete-design.md):
-- 그날(D) 그 이름(label)의 video_uploads 한 줄(영상 완료 배지). Drive 폴더·ETC 복사본(휴지통)·ETC 병합 재요청은 telegram 함수가 한다.
-- 영상조사DB는 제출·계산 기록(submissions·counted_links)이 없어 7일 제한·계산 중 막기가 없다.
-- 그날 ETC 병합이 '병합 중'이면 delete·restore 모두 거절한다 — 돌고 있는 병합이 지울(되살릴) 파일을 이미 읽었을 수 있다
-- (delete = conflict, restore = stale). 같은 트랜잭션에서 상태를 잡고(for share) 지워 그새 시작하는 병합과 어긋나지 않는다.
-- 병합 재요청 여부(etc_done = 그때 상태가 '완료')도 여기서 돌려준다 — 실행할 때 정한다.

create function public.bot_video_plan(p_day date, p_label text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'row', (select to_jsonb(v) from public.video_uploads v where v.day = p_day and v.name = p_label),
    'etc', (select e.status from public.etc_merges e where e.day = p_day),
    -- iWizard 요청(실패·취소 빼고)에 이 label이 영상조사DB로 들어 있는 것 — 요청 본문 videos + 앞선 날 more[].videos
    'iwizard', coalesce((select jsonb_agg(r.id order by r.id) from public.iwizard_requests r
        where r.status not in ('failed', 'cancelled')
          and ((r.day = p_day and p_label = any (r.videos))
               or exists (select 1 from jsonb_array_elements(r.more) e where (e->>'day')::date = p_day and coalesce(e->'videos', '[]'::jsonb) ? p_label))), '[]'::jsonb));
$$;

create function public.bot_video_delete(p_change bigint, p_actor text, p_day date, p_label text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_etc text;
  v_n int;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.bot_changes where id = p_change) then
    raise exception 'not_found';
  end if;
  select e.status into v_etc from public.etc_merges e where e.day = p_day for share;
  if v_etc = '병합 중' then
    raise exception 'conflict';
  end if;
  insert into public.bot_change_rows (change_id, seq, tbl, op, pk, old_row)
  select p_change, 1, 'video_uploads', 'delete', jsonb_build_object('day', v.day, 'name', v.name), to_jsonb(v)
    from public.video_uploads v where v.day = p_day and v.name = p_label;
  delete from public.video_uploads where day = p_day and name = p_label;
  get diagnostics v_n = row_count;
  return jsonb_build_object('rows', v_n, 'etc_done', v_etc = '완료');
end;
$$;

create function public.bot_video_restore(p_change bigint, p_actor text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_day date;
  v_label text;
  v_etc text;
  v_n int;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  select (c.detail->>'day')::date, c.detail->>'label' into v_day, v_label
    from public.bot_changes c where c.id = p_change and c.status = 'executed' and c.detail->>'_tool' = 'video_delete';
  if v_day is null or v_label is null then
    raise exception 'not_found';
  end if;
  if exists (select 1 from public.video_uploads where day = v_day and name = v_label) then
    raise exception 'conflict'; -- 같은 날 같은 이름이 새로 올라왔다
  end if;
  select e.status into v_etc from public.etc_merges e where e.day = v_day for share;
  if v_etc = '병합 중' then
    raise exception 'stale';
  end if;
  -- 도시가 그새 지워졌으면 도시 없이(FK) — 원래 줄의 시각·도시를 그대로
  insert into public.video_uploads (day, name, at, city_id)
  select (r.old_row->>'day')::date, r.old_row->>'name', (r.old_row->>'at')::timestamptz,
         (select c.id from public.cities c where c.id = (r.old_row->>'city_id')::bigint)
    from public.bot_change_rows r where r.change_id = p_change and r.tbl = 'video_uploads';
  get diagnostics v_n = row_count;
  return jsonb_build_object('day', v_day, 'label', v_label, 'rows', v_n, 'etc_done', v_etc = '완료');
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_video_plan(date,text)', 'bot_video_delete(bigint,text,date,text)', 'bot_video_restore(bigint,text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

select public.ai_reader_grant_all();
select public.ai_writer_grant_all();
