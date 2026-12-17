-- 12-17 Drive → Supabase 저장소 이전 1단계(사용자 「현재 기능을 사용하는데 있어서 아무 피해 없이 준비해주고, 뒤에서 옮겨줘」 →
-- 「1단계 시작해줘」): 지금 기능은 그대로 Drive를 쓰고, 뒤에서 복사만 한다(ci/storage_mirror.py, 1시간마다 GitHub 러너).
--  1) storage_mirror = Drive 경로 → 저장소 키 + md5 — 바뀐 것만 다시 복사, Drive에서 지워진 것(10일 정리)은 저장소에서도 지움.
--     키는 경로의 해시(한글 경로는 저장소 키로 못 쓴다) — 나중에 '받기'를 옮길 때 경로로 키를 찾는다.
--  2) storage_egress = PC·웹에 내준 '받을 양'(바이트)을 날마다 — 옮기면 Supabase 전송량이 될 양(무료 250GB/월과 견줘 볼 것).
create table if not exists public.storage_mirror (
  path text primary key,          -- 'KSA_조사관리/조사DB/20261216/…'
  drive_id text not null,
  md5 text not null default '',
  size bigint not null default 0,
  key text not null,              -- 버킷 ksa-mirror 안의 객체 키
  copied_at timestamptz not null default now()
);
alter table public.storage_mirror enable row level security;
revoke all on public.storage_mirror from public, anon, authenticated;

create or replace function public.storage_mirror_state()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('path', path, 'md5', md5, 'key', key, 'size', size)), '[]'::jsonb) from public.storage_mirror;
$$;

create or replace function public.storage_mirror_put(p_rows jsonb)
returns int language sql security definer set search_path = public as $$
  with r as (
    insert into public.storage_mirror (path, drive_id, md5, size, key, copied_at)
    select x->>'path', x->>'drive_id', coalesce(x->>'md5', ''), coalesce((x->>'size')::bigint, 0), x->>'key', now()
      from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) x
    on conflict (path) do update set drive_id = excluded.drive_id, md5 = excluded.md5, size = excluded.size, key = excluded.key, copied_at = now()
    returning 1)
  select count(*)::int from r;
$$;

create or replace function public.storage_mirror_drop(p_paths text[])
returns int language sql security definer set search_path = public as $$
  with d as (delete from public.storage_mirror where path = any(coalesce(p_paths, '{}')) returning 1) select count(*)::int from d;
$$;

-- 확인용: 복사한 파일 수·크기·마지막 복사 시각
create or replace function public.storage_mirror_summary()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('files', count(*), 'bytes', coalesce(sum(size), 0), 'last', max(copied_at)) from public.storage_mirror;
$$;

create table if not exists public.storage_egress (
  day date not null,
  kind text not null,             -- download_list · shp_list · etc_merged_file · control_info_get · asset_get · notice_file_get
  bytes bigint not null default 0,
  calls int not null default 0,
  primary key (day, kind)
);
alter table public.storage_egress enable row level security;
revoke all on public.storage_egress from public, anon, authenticated;

create or replace function public.storage_egress_add(p_kind text, p_bytes bigint)
returns void language sql security definer set search_path = public as $$
  insert into public.storage_egress (day, kind, bytes, calls)
  values ((now() at time zone 'Asia/Riyadh')::date, left(p_kind, 40), greatest(coalesce(p_bytes, 0), 0), 1)
  on conflict (day, kind) do update set bytes = storage_egress.bytes + excluded.bytes, calls = storage_egress.calls + 1;
$$;

do $$
declare
  f text;
begin
  foreach f in array array['storage_mirror_state()', 'storage_mirror_put(jsonb)', 'storage_mirror_drop(text[])',
                           'storage_mirror_summary()', 'storage_egress_add(text,bigint)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;

-- 비공개 버킷(서비스 키만 — 앱 화면·업로더는 아직 안 씀). 파일 하나 상한 5GB(대시보드 Storage 설정의 전체 상한도 5GB 이상이어야).
-- 저장소가 없는 곳(PGlite 테스트·개발 서버)에서는 건너뛴다.
do $$
begin
  if exists (select 1 from information_schema.tables where table_schema = 'storage' and table_name = 'buckets') then
    insert into storage.buckets (id, name, public, file_size_limit)
    values ('ksa-mirror', 'ksa-mirror', false, 5368709120)
    on conflict (id) do nothing;
  end if;
end;
$$;
