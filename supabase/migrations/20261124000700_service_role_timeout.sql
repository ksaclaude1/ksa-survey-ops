-- 117차: compute_targets가 데이터가 늘어 14초(8 MB) — API 기본 시간 제한(약 8초)에 걸려 본문 없는 500(11-20~24 계산 실패).
-- 계산 러너·Edge가 쓰는 service_role만 2분으로(anon·authenticated는 그대로). PostgREST가 역할 설정을 다시 읽게 알린다.
-- ponytail: 시간 제한만 늘림 — 데이터가 계속 늘어 1분을 넘기 시작하면 compute_targets를 도시별로 나눠 받게.
alter role service_role set statement_timeout = '120s';
notify pgrst, 'reload config';
