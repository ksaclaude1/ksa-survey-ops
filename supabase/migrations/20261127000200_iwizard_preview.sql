create function public.app_iwizard_preview(p_actor text, p_id bigint)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  job jsonb;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  select jsonb_build_object('id', id, 'day', day, 'names', names) into job
    from public.iwizard_requests
    where actor = p_actor and status = 'pending' and (p_id is null or id = p_id)
    order by id limit 1;
  return job;
end;
$$;
revoke all on function public.app_iwizard_preview(text,bigint) from public, anon, authenticated;
grant execute on function public.app_iwizard_preview(text,bigint) to service_role;
