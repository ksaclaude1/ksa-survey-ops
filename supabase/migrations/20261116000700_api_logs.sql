-- 103차(사용자 2026-11-16 「api, 웹훅 로그도 볼 수 있게 해줘」): [설정] → [외부 API]에 최근 기록.
-- api_request_log = 조회 API 요청 한 번마다(키 id·엔드포인트·조건·결과 HTTP). 키 원문·응답 본문은 안 남긴다.
-- api_webhook_log = 웹훅 시도 한 번마다(재시도 포함) — 이미 시도마다 부르는 api_webhook_result(Edge·러너 둘 다)가 같이 쌓는다.
-- 30일 지난 줄은 쌓을 때 한 번에 500줄까지만 지운다(Codex: 무거운 한꺼번에 지우기 없음 — 쌓일 때마다 조금씩). 화면도 30일 안만.
-- 요청 기록은 Edge가 분당 상한을 둔다(키마다 70·키 없음 10, 인스턴스마다).
create table public.api_request_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  key_id bigint,
  endpoint text,
  query text,
  status int not null
);
create index api_request_log_at on public.api_request_log (at desc);
alter table public.api_request_log enable row level security;
revoke all on public.api_request_log from public, anon, authenticated;

create table public.api_webhook_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  hook_id bigint,
  event text,
  status int,
  error text
);
create index api_webhook_log_at on public.api_webhook_log (at desc);
alter table public.api_webhook_log enable row level security;
revoke all on public.api_webhook_log from public, anon, authenticated;
revoke all on sequence public.api_request_log_id_seq, public.api_webhook_log_id_seq from public, anon, authenticated;

create function public.api_log_request(p_key bigint, p_endpoint text, p_query text, p_status int)
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.api_request_log where id in (select id from public.api_request_log where at < now() - interval '30 days' order by at limit 500);
  insert into public.api_request_log (key_id, endpoint, query, status) values (p_key, left(p_endpoint, 40), left(p_query, 300), p_status);
$$;

-- 20261105001400 api_webhook_result + 기록 한 줄.
create or replace function public.api_webhook_result(p_id bigint, p_event text, p_status int, p_error text)
returns void
language sql
security definer
set search_path = public
as $$
  update public.api_webhooks
     set last_event = p_event, last_status = p_status, last_error = left(p_error, 300), last_sent_at = now()
   where id = p_id;
  delete from public.api_webhook_log where id in (select id from public.api_webhook_log where at < now() - interval '30 days' order by at limit 500);
  insert into public.api_webhook_log (hook_id, event, status, error) values (p_id, p_event, p_status, left(p_error, 300));
$$;

-- 관리자: 최근 기록(각 최대 p_limit줄, 새것 먼저) — 키·웹훅 이름을 붙여서.
create function public.app_api_logs(p_actor text, p_limit int default 200)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  p_limit := least(greatest(coalesce(p_limit, 200), 1), 500);
  return jsonb_build_object(
    'requests', coalesce((select jsonb_agg(jsonb_build_object('at', r.at, 'key', k.label, 'key_tail', k.key_tail, 'endpoint', r.endpoint,
                                                              'query', r.query, 'status', r.status) order by r.at desc, r.id desc)
                            from (select * from public.api_request_log where at >= now() - interval '30 days' order by at desc, id desc limit p_limit) as r
                            left join public.api_keys as k on k.id = r.key_id), '[]'::jsonb),
    'webhooks', coalesce((select jsonb_agg(jsonb_build_object('at', l.at, 'hook', w.label, 'event', l.event, 'status', l.status,
                                                              'error', l.error) order by l.at desc, l.id desc)
                            from (select * from public.api_webhook_log where at >= now() - interval '30 days' order by at desc, id desc limit p_limit) as l
                            left join public.api_webhooks as w on w.id = l.hook_id), '[]'::jsonb));
end;
$$;

revoke all on function public.api_log_request(bigint, text, text, int) from public, anon, authenticated;
revoke all on function public.app_api_logs(text, int) from public, anon, authenticated;
grant execute on function public.api_log_request(bigint, text, text, int) to service_role;
grant execute on function public.app_api_logs(text, int) to service_role;
