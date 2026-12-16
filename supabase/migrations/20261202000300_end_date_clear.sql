-- 178차(사용자 2026-12-02 「바운더리 현황 자동으로 완료 되어버리면 날짜 삭제가 안되네. 진행중으로 바꾸고 완료날짜 삭제하고 싶은데」):
-- 사람 완료일이 비면 자동 완료일이 보여서(eff_end) 지울 수 없었다. 완료일 칸을 비우면(set_dates clear) end_cleared — 사람 쪽이 이기는 동안
-- 보이는 완료일 없음. 그때 보이는 상태가 아직 완료(계산의 status_auto 등)면 진행중으로 고른 것으로 둔다(순서 상관없이 진행중 + 날짜 없음).
-- ↺(자동으로 되돌리기, clear 없음)·날짜 넣기는 end_cleared를 끈다. 계산이 나중에 다른 자동 완료일을 내면 그게 이긴다(새 판단).
-- 되돌리기: 20261105000100 eff_end·20261105000250 app_set_dates 다시 + alter table boundaries drop column end_cleared.
alter table public.boundaries add column if not exists end_cleared boolean not null default false;

create or replace function public.eff_end(b public.boundaries) returns date
language sql immutable
as $$ select case when public.end_manual_wins(b) then case when b.end_cleared then null else coalesce(b.end_manual, b.end_auto) end
                  else coalesce(b.end_auto, b.end_manual) end $$;

drop function public.app_set_dates(text, bigint, text, text, date);
-- 20261105000250 본문 + p_clear
create function public.app_set_dates(p_actor text, p_city bigint, p_bid text, p_which text, p_date date, p_clear boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.boundaries;
  v_new_start date;
  v_new_end date;
  v_new public.boundaries;
  v_clear boolean := p_which = 'end' and p_date is null and coalesce(p_clear, false);
  v_down boolean;
begin
  if p_which not in ('start', 'end') then
    raise exception 'bad_request';
  end if;

  select * into v_row from public.boundaries where city_id = p_city and bid = p_bid for update;
  if not found then
    raise exception 'not_found';
  end if;
  if not public.is_admin(p_actor) and not (public.is_surveyor(p_actor) and v_row.assignee is not distinct from p_actor) then
    raise exception 'forbidden';
  end if;

  v_new_start := case when p_which = 'start' then p_date else v_row.start_manual end;
  v_new_end := case when p_which = 'end' then p_date else v_row.end_manual end;
  if p_which = 'end' and p_date is not null and v_row.done_filled_start and v_row.start_manual > p_date then
    v_new_start := p_date;
  end if;
  v_new := v_row;
  v_new.start_manual := v_new_start;
  v_new.end_manual := v_new_end;
  if p_which = 'start' or v_new_start is distinct from v_row.start_manual then
    v_new.start_manual_at := now();
  end if;
  if p_which = 'end' then
    v_new.end_manual_at := now();
    v_new.end_cleared := v_clear;
  end if;
  if public.eff_start(v_new) > public.eff_end(v_new) then
    raise exception 'bad_request';
  end if;
  v_down := v_clear and public.eff_status(v_new) = '완료';

  update public.boundaries
     set start_manual = v_new.start_manual,
         end_manual = v_new.end_manual,
         start_manual_at = v_new.start_manual_at,
         end_manual_at = v_new.end_manual_at,
         end_cleared = v_new.end_cleared,
         status_manual = case when v_down then '진행중' else status_manual end,
         status_manual_at = case when v_down then now() else status_manual_at end
   where city_id = p_city and bid = p_bid;

  return public.app_boundary_row(p_city, p_bid);
end;
$$;

revoke all on function public.app_set_dates(text, bigint, text, text, date, boolean) from public, anon, authenticated;
grant execute on function public.app_set_dates(text, bigint, text, text, date, boolean) to service_role;
