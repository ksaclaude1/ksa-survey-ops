create table public.iwizard_requests (
  id bigint generated always as identity primary key,
  actor text not null,
  day date not null,
  names text[] not null,
  status text not null default 'pending',
  created_at timestamptz not null default now()
);
alter table public.iwizard_requests enable row level security;
revoke all on public.iwizard_requests from public, anon, authenticated;
create unique index iwizard_pending_request on public.iwizard_requests(actor, day, names) where status = 'pending';

create function public.app_iwizard_request(p_actor text, p_day date, p_names text[])
returns bigint language plpgsql security definer set search_path = public as $$
declare
  selected text[];
  request_id bigint;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_day is null or coalesce(cardinality(p_names), 0) not between 1 and 50 then raise exception 'bad_request'; end if;
  select array_agg(distinct s.name order by s.name) into selected
    from public.submissions s where s.day = p_day and s.state = '완료' and s.name = any(p_names)
    and not exists (select 1 from public.users u where u.name = s.name and u.hidden);
  if cardinality(selected) is distinct from cardinality(p_names) then raise exception 'bad_request'; end if;
  insert into public.iwizard_requests(actor, day, names) values(p_actor, p_day, selected)
    on conflict(actor, day, names) where status = 'pending' do update set actor = excluded.actor
    returning id into request_id;
  return request_id;
end;
$$;
revoke all on function public.app_iwizard_request(text,date,text[]) from public, anon, authenticated;
grant execute on function public.app_iwizard_request(text,date,text[]) to service_role;
