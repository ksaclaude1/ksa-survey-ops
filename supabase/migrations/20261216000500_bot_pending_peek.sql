-- 12-16(사용자 「텔레그램에서 iwizard 업로드랑 병합 요청하면 내가 날짜랑 올릴 조사자 선택할 수 있게」): 버튼으로 고르는 동안
-- 확인 기다리는 명령을 지우지 않고 읽는다(버튼 누를 때마다 bot_pending_set으로 고쳐 쓰고, [요청]은 bot_pending_take로 한 번만).
create or replace function public.bot_pending_peek(p_chat text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('tool', tool, 'args', args, 'summary', summary)
    from public.bot_pending where chat = p_chat and created_at > now() - interval '10 minutes';
$$;
revoke all on function public.bot_pending_peek(text) from public, anon, authenticated;
grant execute on function public.bot_pending_peek(text) to service_role;
