#!/usr/bin/env bash
# Supabase DB(public 스키마) → 이 서버 DB로 한 번 옮기기. install.sh 뒤에 실행.
# 사용: bash migrate.sh  → Supabase 접속 문자열을 물어본다(화면에 안 보임, 파일에 안 남김).
#   대시보드 → Project Settings → Database → Connection string(Session pooler, 5432) + DB 비밀번호.
set -euo pipefail
cd "$(dirname "$0")"
DOCKER="sudo docker"

read -rsp "Supabase 접속 문자열(postgresql://...): " SRC; echo
DUMP=backups/supabase_public_$(date +%F_%H%M).dump
mkdir -p backups

# 서버의 postgres:17 이미지 안 pg_dump 사용(원본 17.x와 같은 판).
$DOCKER run --rm -e SRC="$SRC" postgres:17 sh -c 'pg_dump "$SRC" --schema=public --no-owner -Fc' > "$DUMP"
echo "받음: $DUMP ($(du -h "$DUMP" | cut -f1))"

# 새 DB에 이미 public 객체가 있으면 멈춘다(두 번 붓기 방지).
N=$($DOCKER compose exec -T db psql -U postgres -tAc "select count(*) from pg_tables where schemaname='public'")
[ "$N" = "0" ] || { echo "새 DB public에 표가 $N개 있음 — 비운 뒤 다시"; exit 1; }

# 원본에만 있는 역할(supabase_admin 등)에 주는 GRANT는 실패해도 된다 → ON_ERROR_STOP 없이, 오류만 따로 모음.
$DOCKER compose exec -T db pg_restore -U postgres -d postgres --no-owner < "$DUMP" 2> backups/restore_errors.txt || true
echo "복원 오류 줄 수: $(grep -c ERROR backups/restore_errors.txt || true) (역할 없음 GRANT 오류는 무시해도 됨 — backups/restore_errors.txt)"

$DOCKER compose exec -T db psql -U postgres -tAc \
  "select 'public 표 '||count(*) from pg_tables where schemaname='public' union all
   select 'public 함수 '||count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'"
$DOCKER compose restart rest fn >/dev/null
echo "끝 — PostgREST·함수 다시 띄움"
