-- 59차(사용자 2026-11-10 "바운더리 선 색도 진행중 진행완료 등 항목별로 선택할 수 있게 해줘"):
-- settings 'map_stroke' 도시 값 = {"done", "doing", "planned", "main"?: "#RRGGBB" | "status", "width": null | 1~4} — 상태마다 선 색.
-- "status" = 그 상태 색(58차 전 그대로). main = 메인도로 칸 선(없으면 "status"). 다른 키 없음.
-- 58차 옛 모양 {"boundary_stroke", "boundary_stroke_w"}도 받는다(Edge를 새로 배포하기 전 잠깐 — 화면은 둘 다 읽는다).
-- 20261110000200_map_stroke.sql 본문 + 검사만 바꿈(이미 배포된 파일은 손대지 않는다).
create or replace function public.app_map_stroke_set(p_actor text, p_city bigint, p_value jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_all jsonb;
  v_keys text;
  v_k text;
begin
  if not public.is_admin(p_actor) then
    raise exception 'forbidden';
  end if;
  if not exists (select 1 from public.cities as c where c.id = p_city) then
    raise exception 'not_found';
  end if;
  if jsonb_typeof(p_value) = 'null' then
    p_value := null; -- PostgREST는 JSON null을 jsonb 'null'로 넘긴다
  end if;
  if p_value is not null then
    if jsonb_typeof(p_value) is distinct from 'object' then
      raise exception 'bad_request';
    end if;
    select string_agg(k, ',' order by k) into v_keys from jsonb_object_keys(p_value) as k;
    if v_keys = 'boundary_stroke,boundary_stroke_w' then -- 58차 옛 모양
      if jsonb_typeof(p_value -> 'boundary_stroke') is distinct from 'string'
         or not ((p_value ->> 'boundary_stroke') = 'status' or (p_value ->> 'boundary_stroke') ~ '^#[0-9A-Fa-f]{6}$')
         or not (jsonb_typeof(p_value -> 'boundary_stroke_w') = 'null'
                 or (p_value -> 'boundary_stroke_w') in ('1'::jsonb, '2'::jsonb, '3'::jsonb, '4'::jsonb)) then
        raise exception 'bad_request';
      end if;
    elsif v_keys in ('doing,done,main,planned,width', 'doing,done,planned,width') then
      foreach v_k in array array['done', 'doing', 'planned', 'main'] loop
        if p_value ? v_k and (jsonb_typeof(p_value -> v_k) is distinct from 'string'
           or not ((p_value ->> v_k) = 'status' or (p_value ->> v_k) ~ '^#[0-9A-Fa-f]{6}$')) then
          raise exception 'bad_request';
        end if;
      end loop;
      if not (jsonb_typeof(p_value -> 'width') = 'null'
              or (p_value -> 'width') in ('1'::jsonb, '2'::jsonb, '3'::jsonb, '4'::jsonb)) then
        raise exception 'bad_request';
      end if;
    else
      raise exception 'bad_request';
    end if;
  end if;
  insert into public.settings (key, value) values ('map_stroke', '{}') on conflict (key) do nothing;
  update public.settings as s
     set value = case when p_value is null then (case when jsonb_typeof(s.value) = 'object' then s.value else '{}'::jsonb end) - p_city::text
                      else (case when jsonb_typeof(s.value) = 'object' then s.value else '{}'::jsonb end) || jsonb_build_object(p_city::text, p_value) end
   where s.key = 'map_stroke'
  returning s.value into v_all;
  return v_all;
end;
$$;
revoke all on function public.app_map_stroke_set(text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.app_map_stroke_set(text, bigint, jsonb) to service_role;
