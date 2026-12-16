-- 12-16(사용자 「단톡방에 있으면 텔래그램 id 없어도 돼?」 → 「응 그렇게 바꾸고」): 허가한 단톡방이면 등록 안 한 사람도 보기 기능(질문·현황·/weekly)을.
-- 명령·PC로 받기·올리기·/저장은 그대로 등록된 사람만. 방은 봇이 그 방에서 불릴 때 기억하고(enabled=false), 관리자가 웹 [설정]에서 켠다.
create table if not exists public.bot_groups (
  chat_id bigint primary key,
  title text not null default '',
  enabled boolean not null default false,
  seen_at timestamptz not null default now()
);
alter table public.bot_groups enable row level security;
revoke all on public.bot_groups from public, anon, authenticated;

-- 봇(서비스 키): 단톡방에서 불렸을 때 기억 → 허가됐는지
create or replace function public.bot_group_seen(p_chat bigint, p_title text)
returns boolean language sql security definer set search_path = public as $$
  insert into public.bot_groups (chat_id, title) values (p_chat, left(coalesce(p_title, ''), 120))
  on conflict (chat_id) do update set title = excluded.title, seen_at = now()
  returning enabled;
$$;

create or replace function public.app_bot_groups_get(p_actor text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('chat_id', chat_id, 'title', title, 'enabled', enabled, 'seen_at', seen_at)
                                    order by enabled desc, seen_at desc) from public.bot_groups), '[]'::jsonb);
end;
$$;

-- 켜 둘 방 id 목록 = 통째로(목록에 없는 방은 끔)
create or replace function public.app_bot_groups_set(p_actor text, p_enabled bigint[])
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  update public.bot_groups set enabled = chat_id = any(coalesce(p_enabled, '{}'));
  return public.app_bot_groups_get(p_actor);
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['bot_group_seen(bigint,text)', 'app_bot_groups_get(text)', 'app_bot_groups_set(text,bigint[])'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
