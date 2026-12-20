-- 12-20 사용자 「iwizard 완료 로그 클라우드에 저장 되는 거지?? 에러 로그도 보내?? 아니면 보내 주게 해주고, 저장 안되면 저장까지」
-- 1) app_iwizard_update: 끝난 단계(done·needs_review·failed)면 그 요청의 날짜·이름·오류·자세히·로그를 돌려준다 —
--    upload-session이 응답 뒤에 Drive KSA_조사관리/조사DB/iWizard_로그/{YYYYMMDD}/ 에 txt로 저장한다(실행기에는 {}만).
--    본문은 20261216000800 그대로 + 끝에 돌려주기.
-- 2) iwizard_notify: 실패·확인 필요 때 텔레그램 파일에 오류 + 오류 자세히(오류 창·실행기 기록 — 예전엔 DB에만) + iWizard 로그.
--    본문은 20261217001300 그대로 + 파일 글.
create or replace function public.app_iwizard_update(p_actor text, p_id bigint, p_token uuid, p_stage text, p_error text,
                                                     p_detail text default null, p_log text default null, p_full text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  n int;
  r public.iwizard_requests;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_stage not in ('downloading', 'uploading', 'extracting', 'publishing', 'done', 'needs_review', 'failed') then raise exception 'bad_request'; end if;
  update public.iwizard_requests
     set stage = p_stage,
         status = case p_stage when 'done' then 'done' when 'needs_review' then 'needs_review' when 'failed' then 'failed' else 'claimed' end,
         error = case when p_stage in ('needs_review', 'failed') then left(p_error, 2000) else null end,
         detail = case when p_stage in ('needs_review', 'failed') then left(p_detail, 20000) else detail end,
         live_log = coalesce(left(p_log, 20000), live_log),
         full_log = case when p_stage in ('done', 'needs_review', 'failed') and p_full is not null then left(p_full, 500000) else full_log end,
         updated_at = now()
   where id = p_id and claim_token = p_token and status = 'claimed'
   returning * into r;
  get diagnostics n = row_count;
  if n = 0 then raise exception 'conflict'; end if;
  update public.iwizard_agents set seen_at = now() where worker_id = r.worker_id;
  if p_stage not in ('done', 'needs_review', 'failed') then return '{}'::jsonb; end if;
  return jsonb_build_object('id', r.id, 'day', r.day, 'names', to_jsonb(r.names), 'videos', to_jsonb(r.videos), 'status', r.status,
                            'error', r.error, 'detail', r.detail, 'log', coalesce(nullif(r.full_log, ''), r.live_log));
end;
$$;

create or replace function public.iwizard_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  chat bigint := public.bot_chat_for(new.actor, new.notify_chat);
  who text := array_to_string(new.names || array(select v || '(영상)' from unnest(new.videos) v), ', ');
  head text := format('iWizard 요청 %s번 · %s · %s', new.id, new.day, who);
  logtext text := coalesce(nullif(new.full_log, ''), nullif(new.live_log, ''));
  bad boolean := new.status in ('failed', 'needs_review');
  filetext text;
  msg text;
begin
  if chat is null then return new; end if;
  if new.status is distinct from old.status and new.status in ('done', 'failed', 'needs_review', 'cancelled') then
    filetext := case when new.status = 'cancelled' then null
                     when bad then concat_ws(E'\n', '[오류]', coalesce(new.error, '(없음)'), '',
                                             '[오류 자세히 — 오류 창·실행기 기록]', coalesce(nullif(new.detail, ''), '(없음)'), '',
                                             '[iWizard 로그]', coalesce(logtext, '(없음)'))
                     else logtext end;
    if filetext is not null then
      insert into public.bot_outbox(chat, text, file_name, file_text)
      values (chat, left(head || case when bad then ' — 오류 내용 + 전체 로그' else ' — 전체 로그(조사DB 업로드 + SHP 추출)' end, 1000),
              format('iwizard_%s_%s_%s.txt', new.id, to_char(new.day, 'YYYYMMDD'), case when bad then 'error_log' else 'log' end), filetext);
    end if;
    msg := case new.status when 'done' then '✅ 완료 — 조사DB 업로드·SHP 추출이 모두 끝났습니다' when 'failed' then '❌ 실패했습니다'
                           when 'needs_review' then '⚠ 확인이 필요합니다(업로드 결과를 확인하세요)' else '취소됐습니다' end
        || E'\n' || head || public.bot_minutes(new.claimed_at, new.updated_at)
        || case when new.status = 'done' then format(E'\nSHP: %s_survey_Data.zip', to_char(new.day, 'YYYYMMDD')) else '' end
        || coalesce(E'\n오류: ' || new.error, '')
        || case when filetext is null then '' when bad then E'\n오류 내용·전체 로그는 위 파일에 있습니다.' else E'\n전체 로그는 위 파일에 있습니다.' end;
  elsif new.status is distinct from old.status and new.status = 'pending' and old.status = 'claimed' then
    msg := '⏸ 실행기 연락이 끊겨 다시 대기합니다' || E'\n' || head;
  elsif new.status = 'claimed' and new.stage is distinct from old.stage then
    msg := case new.stage when 'downloading' then '📥 1/4 데이터 받는 중' when 'uploading' then '⬆ 2/4 iWizard 업로드 중'
                          when 'extracting' then E'✅ 조사DB 업로드 완료\n🗺 3/4 SHP 추출 중' when 'publishing' then '☁ 4/4 SHP를 Drive에 올리는 중' end
        || E'\n' || head;
  end if;
  if msg is not null then insert into public.bot_outbox(chat, text) values (chat, left(msg, 8000)); end if;
  return new;
end;
$$;

revoke all on function public.app_iwizard_update(text, bigint, uuid, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.app_iwizard_update(text, bigint, uuid, text, text, text, text, text) to service_role;
revoke all on function public.iwizard_notify() from public, anon, authenticated;
grant execute on function public.iwizard_notify() to service_role;
