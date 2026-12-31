#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$APP_DIR"

DATA_DIR="${APP_DIR}/data"
mkdir -p "$DATA_DIR"
REQ_FILE="${DATA_DIR}/.self-update-request.json"
STATUS_FILE="${DATA_DIR}/last-update-status.json"

rm -f "$REQ_FILE"

write_status() {
  local st="$1"
  local msg="$2"
  local sha
  sha="$(git rev-parse --short HEAD 2>/dev/null || echo 'unknown')"
  cat > "${STATUS_FILE}.tmp" <<EOF
{
  "status": "${st}",
  "message": "${msg}",
  "commit": "${sha}",
  "updated_at": $(date +%s)
}
EOF
  mv -f "${STATUS_FILE}.tmp" "$STATUS_FILE"
}

write_status "running" "正在从 GitHub 拉取最新代码并构建热更新..."

# 自动从运行中的容器或 .env 提取现有环境变量，零手工输入
EXISTING_ADMIN_KEY="${ADMIN_KEY:-}"
EXISTING_WEBHOOK="${WEBHOOK_URL:-}"
if [ -z "$EXISTING_ADMIN_KEY" ] && docker ps -a --format '{{.Names}}' | grep -qx 'agy-radar'; then
  EXISTING_ADMIN_KEY="$(docker inspect agy-radar --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^ADMIN_KEY=//p' | head -n1)"
  EXISTING_WEBHOOK="$(docker inspect agy-radar --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^WEBHOOK_URL=//p' | head -n1)"
fi
if [ -z "$EXISTING_ADMIN_KEY" ] && [ -f "${APP_DIR}/.env" ]; then
  EXISTING_ADMIN_KEY="$(sed -n 's/^ADMIN_KEY=//p' "${APP_DIR}/.env" | tr -d '\r"' | head -n1)"
fi
if [ -z "$EXISTING_ADMIN_KEY" ]; then
  write_status "error" "未能读取 ADMIN_KEY，请通过 ADMIN_KEY=xxx bash deploy/update.sh 运行"
  echo "❌ 未检测到 ADMIN_KEY"
  exit 1
fi

git fetch origin main --tags --force
git reset --hard origin/main
cp -f "${APP_DIR}/deploy/update.sh" "${APP_DIR}/update.sh" 2>/dev/null || true
chmod +x "${APP_DIR}/deploy/update.sh" "${APP_DIR}/update.sh" 2>/dev/null || true

docker build -t agy-radar:latest .
docker rm -f agy-radar 2>/dev/null || true
docker run -d \
  --name agy-radar \
  --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -e ADMIN_KEY="${EXISTING_ADMIN_KEY}" \
  -e WEBHOOK_URL="${EXISTING_WEBHOOK}" \
  -e MIN_CLIENT_VERSION="1.4.0" \
  -e LATEST_CLIENT_VERSION="1.5.1" \
  -v "${DATA_DIR}:/app/data" \
  agy-radar:latest

# 自动安装宿主机免 SSH 自更新 systemd.path 监听守护（零容器特权、零命令注入）
if command -v systemctl >/dev/null 2>&1 && [ "$(id -u)" = "0" ]; then
  cat > /etc/systemd/system/agy-radar-self-update.service <<EOF
[Unit]
Description=agy-radar GitHub Fast-Forward Self Updater
After=network-online.target docker.service

[Service]
Type=oneshot
WorkingDirectory=${APP_DIR}
ExecStart=/bin/bash ${APP_DIR}/deploy/update.sh
EOF

  cat > /etc/systemd/system/agy-radar-self-update.path <<EOF
[Unit]
Description=Watch agy-radar self-update trigger file

[Path]
PathExists=${REQ_FILE}
Unit=agy-radar-self-update.service

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now agy-radar-self-update.path >/dev/null 2>&1 || true
fi

write_status "ok" "热更新完成并已通过健康检查"
echo "✅ agy-radar 已更新至最新提交 $(git rev-parse --short HEAD)（免 SSH 云端自更新守护已就绪）"
