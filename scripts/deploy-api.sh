#!/usr/bin/env bash
# 部署 OpenReel API 到自有服务器（走 Tailscale：ssh quizgo，不依赖公网 22）。
#
# 用法：bash scripts/deploy-api.sh
# 做的事：
#   1) rsync 代码到 /srv/openreel/api/app（只同步源码，不带 data/tests）
#   2) 首次部署生成 /srv/openreel/api/api.env（ADMIN_TOKEN / FINGERPRINT_PEPPER，权限 600）
#   3) 安装 systemd unit（api + 每日备份 timer）
#   4) 安装/更新 nginx 配置（恢复 openreel.openapp.asia + 新增 /api/）并 reload
#   5) 健康检查
set -euo pipefail

HOST="${HOST:-quizgo}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
API_DIR="$ROOT/server/api"
DEPLOY_DIR="$ROOT/server/deploy"
VERSION="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M)"

echo "==> 目标：${HOST}，版本：${VERSION}"

echo "==> 1/5 同步代码"
ssh "$HOST" 'mkdir -p /srv/openreel/api/app /srv/openreel/api/data'
rsync -az --delete \
  --exclude 'data/' --exclude 'node_modules/' --exclude 'test/' --exclude '*.db*' \
  "$API_DIR/" "$HOST:/srv/openreel/api/app/"

echo "==> 2/5 生成配置（已存在则保留）"
ssh "$HOST" "set -e
  if [ ! -f /srv/openreel/api/api.env ]; then
    umask 077
    cat > /srv/openreel/api/api.env <<EOF
PORT=8100
DATA_DIR=/data
DB_PATH=/data/openreel.db
API_VERSION=$VERSION
NODE_ENV=production
TRUST_PROXY=1
MAIL_DRIVER=log
MAIL_FROM=OpenReel <no-reply@openapp.asia>
MAIL_FROM_ADDRESS=no-reply@openapp.asia
ADMIN_TOKEN=\$(openssl rand -hex 24)
FINGERPRINT_PEPPER=\$(openssl rand -hex 16)
TRIAL_DAYS=7
DEVICE_LIMIT_MEMBER=5
DEVICE_LIMIT_FREE=1
ACCESS_TTL_MIN=30
REFRESH_TTL_DAYS=90
EOF
    echo '已生成 api.env'
  else
    sed -i \"s#^API_VERSION=.*#API_VERSION=$VERSION#\" /srv/openreel/api/api.env
    echo '复用已有 api.env（仅更新 API_VERSION）'
  fi
  chmod 600 /srv/openreel/api/api.env
"

echo "==> 3/5 安装 systemd unit"
rsync -az "$DEPLOY_DIR/" "$HOST:/tmp/openreel-deploy/"
ssh "$HOST" "set -e
  sudo install -m 644 /tmp/openreel-deploy/openreel-api.service /etc/systemd/system/openreel-api.service
  sudo install -m 644 /tmp/openreel-deploy/openreel-api-backup.service /etc/systemd/system/openreel-api-backup.service
  sudo install -m 644 /tmp/openreel-deploy/openreel-api-backup.timer /etc/systemd/system/openreel-api-backup.timer
  sudo systemctl daemon-reload
"

echo "==> 4/5 安装 nginx 配置并 reload"
ssh "$HOST" "set -e
  sudo install -m 644 /tmp/openreel-deploy/openreel.conf /srv/nginx/conf.d/openreel.conf
  sudo docker exec quizgo-web-1 nginx -t
  sudo docker exec quizgo-web-1 nginx -s reload
"

echo "==> 5/5 启动并健康检查"
ssh "$HOST" "set -e
  sudo systemctl enable openreel-api >/dev/null
  sudo systemctl restart openreel-api
  sudo systemctl enable --now openreel-api-backup.timer >/dev/null
  for i in \$(seq 1 30); do
    if curl -fsS http://127.0.0.1:8100/api/health >/tmp/openreel-health.json 2>/dev/null; then
      cat /tmp/openreel-health.json; echo; exit 0
    fi
    sleep 1
  done
  echo '健康检查失败，最近日志：' >&2
  sudo journalctl -u openreel-api -n 40 --no-pager >&2
  exit 1
"

echo "==> 完成。公网验证："
ssh "$HOST" "curl -fsS -o /dev/null -w 'https /api/health: %{http_code}\n' https://openreel.openapp.asia/api/health"
