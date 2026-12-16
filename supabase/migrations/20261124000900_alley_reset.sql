-- 123차(사용자 2026-11-24 「사이트 전부 초기화 한 번 하고 다시 시트에서 덮어 씌워야 될 거 같은데 … 메인도로 말고 골목길만」,
-- 「23일 데이터는 수동으로 밀어넣을 거니까 지금은 시트에 맞추는 게 맞아」): 모든 도시 골목길(kind <> 'main') 바운더리의 상태·날짜·실적을
-- 처음(진행예정)으로 되돌린다. 그 뒤 관리자가 도시마다 [시트 가져오기]로 덮어쓴다 — 시트 가져오기는 완료·진행중을 올리기만 하고
-- 내리지 않아서(app_sheet_import) 먼저 비워야 시트와 같아진다.
-- 남기는 것: 담당(시트가 덮어씀)·폴리곤·연장·RK4 배정 연장·링크 묶음·영상 조사(video_*)·메모(시트가 덮어씀)·조사자 일일 기록(daily_*).
-- 센 링크(counted_links)·바운더리 일별 상태(boundary_days)도 골목은 지운다 — 남기면 다음 계산이 누적 완료로 다시 올린다.
-- 되돌리기: 아래 backup_123_* 표에서 되살린다(같은 키로 update/insert).

create table if not exists public.backup_123_boundaries as select * from public.boundaries where kind <> 'main';
create table if not exists public.backup_123_counted_links as select * from public.counted_links where kind <> 'main';
create table if not exists public.backup_123_boundary_days as
  select d.* from public.boundary_days as d
    join public.boundaries as b on b.city_id = d.city_id and b.bid = d.bid
   where b.kind <> 'main';
revoke all on public.backup_123_boundaries, public.backup_123_counted_links, public.backup_123_boundary_days from anon, authenticated;

delete from public.counted_links where kind <> 'main';
delete from public.boundary_days as d
 using public.boundaries as b
 where b.city_id = d.city_id and b.bid = d.bid and b.kind <> 'main';

update public.boundaries set
    status_manual = default, status_manual_at = null,
    manual_done = default, manual_by = null, manual_at = null,
    manual_done_on = default, manual_done_on_at = null,
    status_auto = default, status_auto_at = now(),
    start_auto = null, start_auto_at = null, start_flag = default,
    end_auto = null, end_auto_at = null, end_flag = default,
    start_manual = null, start_manual_at = null,
    end_manual = null, end_manual_at = null,
    done_filled_start = default, done_filled_end = default,
    done_m = default, done_m_at = null, done_rk4_m = default,
    done_auto_day = default, manual_rk4_day = default,
    field_done = default, field_done_at = null, field_done_by = null, field_done_manual_off = default
  where kind <> 'main';

update public.cities set sheet_imported_at = null where id in (select distinct city_id from public.boundaries where kind <> 'main');
