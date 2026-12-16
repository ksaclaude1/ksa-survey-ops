-- 12-16(사용자 「공지에 파일이 안올라가네. 내려 받을 수도 있어야 돼. 이미지도 보여지게」): 공지 첨부.
-- 파일 자체는 Drive KSA_조사관리/공지첨부/(asset_sessions kind notice — 관리자), 여기엔 목록만 [{name(Drive 이름 n…_), label(원래 이름), size}].
-- 받기는 notice_file_get(로그인한 누구나). 20261126000100 app_notices·app_notice_save 그대로 + files.
alter table public.notices add column if not exists files jsonb not null default '[]'::jsonb;

create or replace function public.app_notices(p_actor text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform public.app_me(p_actor);
  return coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'category', n.category, 'title', n.title, 'body', n.body,
                                                       'pinned', n.pinned, 'author', n.author, 'files', n.files,
                                                       'created_at', n.created_at, 'updated_at', n.updated_at)
                                    order by n.pinned desc, n.created_at desc, n.id desc)
                     from (select * from public.notices order by pinned desc, created_at desc, id desc limit 500) as n), '[]'::jsonb);
end;
$$;

drop function if exists public.app_notice_save(text, bigint, text, text, text, boolean);
-- p_files null = 첨부 그대로(옛 화면), 배열 = 통째로 바꿈(10개까지, 모양은 함수 notice_save가 이미 봤다 — 여기선 개수·이름 앞머리만 한 번 더)
create function public.app_notice_save(p_actor text, p_id bigint, p_category text, p_title text, p_body text, p_pinned boolean,
                                       p_files jsonb default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_id bigint;
begin
  if not public.is_admin(p_actor) then raise exception 'forbidden'; end if;
  if p_title is null or char_length(btrim(p_title)) not between 1 and 200 or char_length(coalesce(p_body, '')) > 20000
     or p_category is null or char_length(btrim(p_category)) not between 1 and 30 then
    raise exception 'bad_request';
  end if;
  if p_files is not null and (jsonb_typeof(p_files) <> 'array' or jsonb_array_length(p_files) > 10
      or exists (select 1 from jsonb_array_elements(p_files) f where coalesce(f->>'name', '') !~ '^n[0-9a-z]{6,24}_')) then
    raise exception 'bad_request';
  end if;
  if p_id is null then
    insert into public.notices (category, title, body, pinned, author, files)
    values (btrim(p_category), btrim(p_title), coalesce(p_body, ''), coalesce(p_pinned, false), p_actor, coalesce(p_files, '[]'::jsonb))
    returning id into v_id;
  else
    update public.notices set category = btrim(p_category), title = btrim(p_title), body = coalesce(p_body, ''),
                              pinned = coalesce(p_pinned, false), files = coalesce(p_files, files), updated_at = now()
     where id = p_id
    returning id into v_id;
    if v_id is null then raise exception 'not_found'; end if;
  end if;
  return (select jsonb_build_object('id', id, 'category', category, 'title', title, 'body', body, 'pinned', pinned, 'files', files,
                                    'author', author, 'created_at', created_at, 'updated_at', updated_at)
            from public.notices where id = v_id);
end;
$$;
revoke all on function public.app_notice_save(text, bigint, text, text, text, boolean, jsonb) from public, anon, authenticated;
grant execute on function public.app_notice_save(text, bigint, text, text, text, boolean, jsonb) to service_role;
revoke all on function public.app_notices(text) from public, anon, authenticated;
grant execute on function public.app_notices(text) to service_role;
