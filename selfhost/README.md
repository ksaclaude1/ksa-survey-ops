# 자체 서버(오라클 무료 ARM) — 105차

> ⚠️ 145차: 준비만 했고 **운영 아님**(지금 운영 = Supabase `akzsttotcfwqrrxugwbt`). 기준은 [docs/운영.md](../docs/운영.md).


Supabase 무료 전송량 초과(11-20~, `402 exceed_egress_quota`)로 옮김. 앱이 쓰는 건 Postgres + REST RPC + 함수 `upload-session` 하나뿐이라
Postgres 17 · PostgREST · Deno · Caddy(HTTPS) 넷만 띄운다. 주소 모양(`/rest/v1/rpc/*`, `/functions/v1/upload-session`)은 Supabase와 같다.

## 순서
1. (사용자) 오라클 ARM 서버(Ubuntu, A1.Flex) + 콘솔 Security List에 TCP 80·443 열기.
2. 이 PC에서 올리기: 저장소의 `selfhost/`와 `supabase/functions/`(node_modules 빼고)를 서버 `~/ksa/`로 복사.
3. 서버: `cd ~/ksa/selfhost && bash install.sh` → `.env` 생김 → `nano .env`로 GOOGLE_*·GITHUB_TOKEN 채움 → `bash install.sh` 다시.
4. 서버: `bash migrate.sh` (Supabase 접속 문자열을 물음 — 화면·파일에 안 남김).
5. 홈페이지 `web/js/config.js` API_URL → `https://<SITE>/functions/v1/upload-session`, 버전 올려 Pages 배포.
6. GitHub 비밀값 `SUPABASE_URL` → `https://<SITE>`, `SUPABASE_SERVICE_KEY` → `.env`의 SERVICE_ROLE_KEY.
7. 앞으로 마이그레이션: `sudo docker compose exec -T db psql -U postgres -v ON_ERROR_STOP=1 < ../supabase/migrations/<새 파일>.sql`
   함수 고친 뒤: 파일 복사 → `sudo docker compose restart fn`.

## 알아둘 것
- 백업: 매일 03:00 `backups/db_YYYY-MM-DD.dump` 14개 보관(같은 서버 안 — Drive로 빼는 건 나중).
- 오라클 유휴 회수(7일 사용률 20% 미만) 피하려면 계정을 Pay As You Go로 전환(무료 한도 안은 0원).
- TOKEN_SECRET을 새로 만들었으면 모든 사람이 다시 로그인한다.
