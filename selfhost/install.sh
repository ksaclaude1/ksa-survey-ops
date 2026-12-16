#!/usr/bin/env bash
# 오라클 Ubuntu(ARM) 서버에서 한 번: Docker 설치 → 방화벽 80/443 → .env 만들기 → 띄우기 → 매일 백업.
# 사용: ~/ksa/selfhost 에서 `bash install.sh`. 다시 돌려도 된다(있는 .env·데이터는 그대로 둔다).
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER"
fi
DOCKER="sudo docker"

# 오라클 Ubuntu 이미지는 iptables가 22번 말고 다 막는다(콘솔 Security List와 별개).
for p in 80 443; do
  sudo iptables -C INPUT -p tcp --dport $p -j ACCEPT 2>/dev/null || sudo iptables -I INPUT 5 -p tcp --dport $p -j ACCEPT
done
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y netfilter-persistent iptables-persistent >/dev/null
sudo netfilter-persistent save >/dev/null

if [ ! -f .env ]; then
  rnd() { openssl rand -base64 48 | tr -d '/+=\n' | cut -c1-"$1"; }
  JWT_SECRET=$(rnd 48)
  IP=$(curl -fsS https://ifconfig.me)
  SERVICE_ROLE_KEY=$(JWT_SECRET="$JWT_SECRET" python3 - <<'EOF'
import base64,hmac,hashlib,json,os
b=lambda d: base64.urlsafe_b64encode(json.dumps(d,separators=(',',':')).encode()).rstrip(b'=')
h=b({'alg':'HS256','typ':'JWT'}); p=b({'role':'service_role','iss':'ksa-selfhost','iat':1767225600,'exp':4102444800})
s=base64.urlsafe_b64encode(hmac.new(os.environ['JWT_SECRET'].encode(),h+b'.'+p,hashlib.sha256).digest()).rstrip(b'=')
print((h+b'.'+p+b'.'+s).decode())
EOF
)
  umask 077
  cat > .env <<EOF
SITE=${IP//./-}.sslip.io
POSTGRES_PASSWORD=$(rnd 32)
AUTHENTICATOR_PASSWORD=$(rnd 32)
JWT_SECRET=$JWT_SECRET
SERVICE_ROLE_KEY=$SERVICE_ROLE_KEY
APP_ORIGINS=https://ksa-survey.pages.dev
GITHUB_REPO=ksaclaude1/ksa-survey-ops
# ↓ 사용자가 직접 채운다 (Supabase Edge 비밀값과 같은 값). TOKEN_SECRET은 새로 만들어도 된다(모두 다시 로그인).
TOKEN_SECRET=$(rnd 48)
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REFRESH_TOKEN=
GITHUB_TOKEN=
EOF
  echo ".env 만듦 — GOOGLE_*·GITHUB_TOKEN 을 채운 뒤 다시 실행하세요:  nano .env"
  exit 0
fi

grep -qE '^GOOGLE_REFRESH_TOKEN=.+' .env || { echo "GOOGLE_* 가 비어 있음 — nano .env"; exit 1; }
set -a; . ./.env; set +a
mkdir -p data/pg data/caddy backups

$DOCKER compose up -d
until $DOCKER compose exec -T db pg_isready -U postgres >/dev/null 2>&1; do sleep 2; done
$DOCKER compose exec -T db psql -U postgres -v ON_ERROR_STOP=1 -q \
  -c "alter role authenticator password '$AUTHENTICATOR_PASSWORD'"
$DOCKER compose restart rest >/dev/null

# 매일 03:00(서버 시각) DB 백업, 14개 보관.
CRON="0 3 * * * cd $PWD && sudo docker compose exec -T db pg_dump -U postgres -Fc postgres > backups/db_\$(date +\%F).dump && ls -1t backups/*.dump | tail -n +15 | xargs -r rm --"
( crontab -l 2>/dev/null | grep -v 'backups/db_' ; echo "$CRON" ) | crontab -

echo "띄움: https://$SITE  (홈페이지 API_URL = https://$SITE/functions/v1/upload-session)"
