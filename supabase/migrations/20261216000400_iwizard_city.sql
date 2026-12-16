-- 12-16(사용자 「iwizard 받는 곳 폴더에 c:\도시_조사DB로」 — 도시 이름으로): 실행기가 사람마다 C:\{도시}_조사DB\{날짜}\에 넣게
-- claim에 cities = {이름: 도시 이름}을 더한다. 도시 = 그 사람의 upload_city 중 요청 가장 최근 날 이하의 마지막 것
-- (영상조사DB만 낸 날은 upload_city가 없어 앞선 날 도시를 쓴다). 못 찾으면 빠진다 — 실행기가 '도시미정'으로.
create or replace function public.app_iwizard_claim(p_actor text, p_worker text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r public.iwizard_requests;
begin
  if public.is_admin(p_actor) is distinct from true then raise exception 'forbidden'; end if;
  if p_worker is null or length(p_worker) not between 1 and 100 then raise exception 'bad_request'; end if;
  update public.iwizard_requests
     set status = case when stage is null or stage = 'downloading' then 'pending' else 'needs_review' end,
         error = case when stage is null or stage = 'downloading' then error else '실행기 연락이 끊겼습니다 — iWizard 업로드 결과를 확인하세요' end,
         claim_token = case when stage is null or stage = 'downloading' then null else claim_token end,
         updated_at = now()
   where status = 'claimed' and coalesce(updated_at, claimed_at) < now() - interval '30 minutes';
  select * into r from public.iwizard_requests where status = 'pending' order by id for update skip locked limit 1;
  if not found then return null; end if;
  update public.iwizard_requests
     set status = 'claimed', stage = 'downloading', claim_token = gen_random_uuid(), worker_id = p_worker,
         claimed_at = now(), updated_at = now(), error = null
   where id = r.id returning * into r;
  return jsonb_build_object('id', r.id, 'day', r.day, 'names', to_jsonb(r.names), 'videos', to_jsonb(r.videos), 'more', r.more,
                            'claim_token', r.claim_token,
                            'cities', coalesce((
                              select jsonb_object_agg(n.name, c.name)
                                from (select unnest(r.names || r.videos) as name
                                      union select jsonb_array_elements_text(m -> 'names') from jsonb_array_elements(coalesce(r.more, '[]'::jsonb)) m
                                      union select jsonb_array_elements_text(m -> 'videos') from jsonb_array_elements(coalesce(r.more, '[]'::jsonb)) m) n
                                cross join lateral (select uc.city_id from public.upload_city uc
                                                     where uc.name = n.name and uc.day <= r.day
                                                     order by uc.day desc limit 1) u
                                join public.cities c on c.id = u.city_id), '{}'::jsonb));
end;
$$;
revoke all on function public.app_iwizard_claim(text, text) from public, anon, authenticated;
grant execute on function public.app_iwizard_claim(text, text) to service_role;
