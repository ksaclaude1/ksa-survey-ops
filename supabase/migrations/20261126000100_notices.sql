-- 149차(사용자 2026-11-26 「공지사항 같은 게시판을 만들고 … 게시글 검색할 수 있는 기능이랑 카테고리도」): 공지 게시판.
-- 관리자만 쓰기·고치기·지우기, 활성 사용자 누구나 읽기. 글은 작다(제목 200자·본문 2만 자) — DB 용량은 거의 안 쓴다.
-- 전송량: 화면은 대시보드·전체 응답에 최신 글 한 줄(app_notice_latest)만 받고, 목록은 [공지]를 열 때만(app_notices). 검색은 화면이 받은 목록에서.
-- 카테고리는 글자 그대로 저장한다(목록은 화면 web/js/ui/notices.js CATEGORIES — 사용자가 정해 주면 거기만 바꾼다).
create table public.notices (
  id bigint generated always as identity primary key,
  category text not null default '일반' check (char_length(category) between 1 and 30),
  title text not null check (char_length(btrim(title)) between 1 and 200),
  body text not null default '' check (char_length(body) <= 20000),
  pinned boolean not null default false,
  author text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index notices_created_idx on public.notices (created_at desc);
alter table public.notices enable row level security;
revoke all on public.notices from public, anon, authenticated;

-- 목록(활성 사용자). 고정 먼저, 그다음 최신 순. 최대 500개(그 이상은 오래된 것부터 안 보임).
create function public.app_notices(p_actor text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor);
  return coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'category', n.category, 'title', n.title, 'body', n.body,
                                                       'pinned', n.pinned, 'author', n.author,
                                                       'created_at', n.created_at, 'updated_at', n.updated_at)
                                    order by n.pinned desc, n.created_at desc, n.id desc)
                     from (select * from public.notices order by pinned desc, created_at desc, id desc limit 500) as n), '[]'::jsonb);
end;
$$;

-- 최신 글 한 줄(활성 사용자) — 새 글 표시용. 없으면 null.
create function public.app_notice_latest(p_actor text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  perform public.app_me(p_actor);
  return (select jsonb_build_object('id', id, 'category', category, 'title', title, 'created_at', created_at)
            from public.notices order by id desc limit 1);
end;
$$;

-- 쓰기·고치기(관리자). p_id null = 새 글. 돌려주는 값 = 그 글.
create function public.app_notice_save(p_actor text, p_id bigint, p_category text, p_title text, p_body text, p_pinned boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id bigint;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if p_title is null or char_length(btrim(p_title)) not between 1 and 200 or char_length(coalesce(p_body, '')) > 20000
     or p_category is null or char_length(btrim(p_category)) not between 1 and 30 then
    raise exception 'bad_request';
  end if;
  if p_id is null then
    insert into public.notices (category, title, body, pinned, author)
    values (btrim(p_category), btrim(p_title), coalesce(p_body, ''), coalesce(p_pinned, false), p_actor)
    returning id into v_id;
  else
    update public.notices set category = btrim(p_category), title = btrim(p_title), body = coalesce(p_body, ''),
                              pinned = coalesce(p_pinned, false), updated_at = now()
     where id = p_id
    returning id into v_id;
    if v_id is null then
      raise exception 'not_found';
    end if;
  end if;
  return (select jsonb_build_object('id', id, 'category', category, 'title', title, 'body', body, 'pinned', pinned,
                                    'author', author, 'created_at', created_at, 'updated_at', updated_at)
            from public.notices where id = v_id);
end;
$$;

create function public.app_notice_delete(p_actor text, p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  delete from public.notices where id = p_id;
  if not found then
    raise exception 'not_found';
  end if;
  return jsonb_build_object('deleted', p_id);
end;
$$;

revoke all on function public.app_notices(text), public.app_notice_latest(text),
  public.app_notice_save(text, bigint, text, text, text, boolean), public.app_notice_delete(text, bigint)
  from public, anon, authenticated;
grant execute on function public.app_notices(text), public.app_notice_latest(text),
  public.app_notice_save(text, bigint, text, text, text, boolean), public.app_notice_delete(text, bigint)
  to service_role;
