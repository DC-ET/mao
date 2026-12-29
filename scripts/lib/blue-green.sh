#!/bin/bash
# Blue-green backend deploy helpers. Sourced by backend-ts/restart.sh and scripts/restart-backend.sh.

set -euo pipefail

: "${MAO_BLUE_GREEN_PORT_A:=9080}"
: "${MAO_BLUE_GREEN_PORT_B:=9081}"
: "${MAO_RUNTIME_DIR:=/opt/mao-data/runtime}"
: "${MAO_NGINX_UPSTREAM_CONF:=/etc/nginx/conf.d/mao-upstream.conf}"
: "${MAO_BLUE_GREEN_DRAIN_SEC:=60}"
: "${MAO_BLUE_GREEN_HEALTH_RETRIES:=60}"
: "${MAO_BLUE_GREEN_HEALTH_INTERVAL_SEC:=1}"
: "${MAO_BLUE_GREEN_STALE_LOCK_SEC:=600}"

bg_active_port_file() {
  echo "${MAO_RUNTIME_DIR}/active-backend-port"
}

bg_deploy_lock_file() {
  echo "${MAO_RUNTIME_DIR}/deploy.lock"
}

bg_pid_file_for_port() {
  local app_dir="$1"
  local port="$2"
  echo "${app_dir}/mao-server-ts-${port}.pid"
}

bg_unit_file_for_port() {
  local app_dir="$1"
  local port="$2"
  echo "${app_dir}/mao-server-ts-${port}.unit"
}

bg_legacy_pid_file() {
  local app_dir="$1"
  echo "${app_dir}/mao-server-ts.pid"
}

bg_ensure_runtime_dir() {
  mkdir -p "${MAO_RUNTIME_DIR}"
}

bg_port_in_use() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -ti "tcp:${port}" -sTCP:LISTEN >/dev/null 2>&1
    return $?
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -tln | grep -q ":${port} "
    return $?
  fi
  return 1
}

bg_read_active_port() {
  local file
  file="$(bg_active_port_file)"
  if [ -f "$file" ]; then
    local port
    port="$(tr -d '[:space:]' < "$file")"
    if [ "$port" = "$MAO_BLUE_GREEN_PORT_A" ] || [ "$port" = "$MAO_BLUE_GREEN_PORT_B" ]; then
      echo "$port"
      return 0
    fi
  fi
  if bg_port_in_use "$MAO_BLUE_GREEN_PORT_A"; then
    echo "$MAO_BLUE_GREEN_PORT_A"
  elif bg_port_in_use "$MAO_BLUE_GREEN_PORT_B"; then
    echo "$MAO_BLUE_GREEN_PORT_B"
  else
    echo "$MAO_BLUE_GREEN_PORT_A"
  fi
}

bg_write_active_port() {
  bg_ensure_runtime_dir
  echo "$1" > "$(bg_active_port_file)"
}

bg_write_deploy_lock() {
  local started_at="$1"
  local old_port="$2"
  local new_port="$3"
  local status="$4"
  bg_ensure_runtime_dir
  cat > "$(bg_deploy_lock_file)" <<EOF
{"startedAt":${started_at},"oldPort":${old_port},"newPort":${new_port},"status":"${status}","drainSec":${MAO_BLUE_GREEN_DRAIN_SEC}}
EOF
}

bg_clear_stale_deploy_lock() {
  local lock_file
  lock_file="$(bg_deploy_lock_file)"
  [ -f "$lock_file" ] || return 0
  local started_at now age
  started_at=$(python3 -c "import json; print(json.load(open('${lock_file}')).get('startedAt',0))" 2>/dev/null || echo 0)
  now=$(date +%s)
  age=$((now - started_at))
  if [ "$age" -gt "$MAO_BLUE_GREEN_STALE_LOCK_SEC" ]; then
    echo "WARN: clearing stale deploy.lock (age=${age}s)"
    rm -f "$lock_file"
  fi
}

bg_rotate_log() {
  local log_file="$1"
  if [ -f "$log_file" ]; then
    local size
    size=$(stat -c%s "$log_file" 2>/dev/null || stat -f%z "$log_file" 2>/dev/null || echo 0)
    local max_bytes=$((100 * 1024 * 1024))
    if [ "$size" -gt "$max_bytes" ] 2>/dev/null; then
      mv "$log_file" "$log_file.$(date +%Y%m%d%H%M%S)"
      ls -t "$log_file".* 2>/dev/null | tail -n +6 | xargs rm -f 2>/dev/null || true
    fi
  fi
}

# 进程所属的蓝绿 transient unit（mao-backend-<port>-*.service），不属于则返回 1。
bg_unit_of_pid() {
  local pid="$1"
  local port="$2"
  [ -r "/proc/${pid}/cgroup" ] || return 1
  local unit
  unit="$(grep -o "mao-backend-${port}-[^/]*\.service" "/proc/${pid}/cgroup" 2>/dev/null | head -n 1 || true)"
  [ -n "$unit" ] || return 1
  echo "$unit"
}

# systemctl stop 并确认已停。stop 失败或仍在运行返回 1。
bg_stop_unit() {
  local unit="$1"
  local port="$2"
  command -v systemctl >/dev/null 2>&1 || return 0
  local load_state state
  load_state="$(systemctl show --property=LoadState --value "$unit" 2>/dev/null || true)"
  if [ -z "$load_state" ] || [ "$load_state" = "not-found" ]; then
    return 0
  fi
  echo "Stopping systemd unit ${unit} (port ${port})..."
  if ! systemctl stop "$unit"; then
    echo "ERROR: systemctl stop ${unit} failed" >&2
    return 1
  fi
  state="$(systemctl is-active "$unit" 2>/dev/null || true)"
  case "$state" in
    active|activating|deactivating|reloading)
      echo "ERROR: systemd unit ${unit} still ${state} after stop" >&2
      return 1
      ;;
  esac
  return 0
}

# 停掉端口上的实例。停不掉返回 1（不吞错），调用方据此让部署失败。
bg_stop_port() {
  local app_dir="$1"
  local port="$2"
  local pid_file unit_file
  pid_file="$(bg_pid_file_for_port "$app_dir" "$port")"
  unit_file="$(bg_unit_file_for_port "$app_dir" "$port")"

  # 蓝绿单元为 Restart=on-failure：kill -9 会被 systemd 当成异常退出并重新拉起旧实例，
  # 所以属于 unit 的进程只能 systemctl stop；stop 成功之前保留 unit 文件。
  if [ -f "$unit_file" ]; then
    local unit
    unit="$(tr -d '[:space:]' < "$unit_file")"
    if [ -n "$unit" ] && ! bg_stop_unit "$unit" "$port"; then
      return 1
    fi
    rm -f "$unit_file"
  fi

  local pid pid_unit
  if [ -f "$pid_file" ]; then
    pid="$(cat "$pid_file")"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      if pid_unit="$(bg_unit_of_pid "$pid" "$port")"; then
        bg_stop_unit "$pid_unit" "$port" || return 1
      else
        echo "Stopping mao-server-ts on port ${port} (PID: ${pid})..."
        kill "$pid" 2>/dev/null || true
        sleep 2
        kill -9 "$pid" 2>/dev/null || true
      fi
    fi
    rm -f "$pid_file"
  fi
  if bg_port_in_use "$port" && command -v lsof >/dev/null 2>&1; then
    for pid in $(lsof -ti "tcp:${port}" -sTCP:LISTEN 2>/dev/null || true); do
      if pid_unit="$(bg_unit_of_pid "$pid" "$port")"; then
        bg_stop_unit "$pid_unit" "$port" || return 1
      else
        kill "$pid" 2>/dev/null || true
        sleep 1
        kill -9 "$pid" 2>/dev/null || true
      fi
    done
  fi
  if bg_port_in_use "$port"; then
    echo "ERROR: port ${port} is still in use after stop" >&2
    return 1
  fi
  return 0
}

bg_migrate_legacy_pid() {
  local app_dir="$1"
  local port="$2"
  local legacy
  legacy="$(bg_legacy_pid_file "$app_dir")"
  local target
  target="$(bg_pid_file_for_port "$app_dir" "$port")"
  if [ -f "$legacy" ] && [ ! -f "$target" ]; then
    mv "$legacy" "$target"
  fi
}

# Start the backend in its own transient unit when systemd is available.
# setsid only escapes the process session; it does not escape the caller's
# cgroup. A deploy launched by a transient systemd unit would therefore have
# its backend killed when the deploy unit exits.
bg_start_port_via_systemd() {
  local app_dir="$1"
  local port="$2"
  local log_file="$3"
  local pid_file="$4"
  local node_bin
  local unit="mao-backend-${port}-$(date +%s)-$$"

  command -v systemd-run >/dev/null 2>&1 || return 1
  node_bin="$(command -v node || true)"
  [ -n "$node_bin" ] || return 1

  : > "$pid_file"
  if ! systemd-run \
    --unit="$unit" \
    --collect \
    --property="WorkingDirectory=${app_dir}" \
    --property="StandardOutput=append:${log_file}" \
    --property="StandardError=append:${log_file}" \
    --property=Restart=on-failure \
    --property=RestartSec=3 \
    --property=OOMScoreAdjust=-500 \
    --property=StartLimitIntervalSec=60 \
    --property=StartLimitBurst=5 \
    --setenv="PATH=${PATH}" \
    bash -c '
      set -a
      . "$1/.env"
      set +a
      export MAO_TS_PORT="$2"
      exec "$3" dist/main.js
    ' _ "$app_dir" "$port" "$node_bin"; then
    echo "WARN: systemd-run failed; falling back to setsid nohup" >&2
    return 1
  fi

  # 记下 unit 名，停止旧实例时先 systemctl stop，避免 kill -9 触发自动重启。
  echo "$unit" > "$(bg_unit_file_for_port "$app_dir" "$port")"

  local i main_pid
  for i in $(seq 1 50); do
    main_pid="$(systemctl show --property MainPID --value "$unit" 2>/dev/null || true)"
    if [ -n "$main_pid" ] && [ "$main_pid" != "0" ]; then
      echo "$main_pid" > "$pid_file"
      echo "Started on port ${port} (PID: ${main_pid}, systemd unit: ${unit})"
      return 0
    fi
    sleep 0.1
  done
  echo "WARN: systemd unit ${unit} started but PID file ${pid_file} is not ready" >&2
  return 0
}

# Start backend without inheriting deploy flock or other stray FDs from the parent shell.
bg_start_port() {
  local app_dir="$1"
  local port="$2"
  local log_dir="$3"
  local log_file="${log_dir}/backend-ts-${port}.log"
  local pid_file
  pid_file="$(bg_pid_file_for_port "$app_dir" "$port")"

  # 部署必须跑这次构建的 dist：端口上残留的实例（含 systemd 按 Restart=on-failure
  # 用旧 dist 自动拉起 / 正在拉起的 unit）一律先停再起，不复用。
  if [ -f "$pid_file" ] || [ -f "$(bg_unit_file_for_port "$app_dir" "$port")" ] || bg_port_in_use "$port"; then
    echo "Stopping existing instance on port ${port} before starting this build..."
    if ! bg_stop_port "$app_dir" "$port"; then
      echo "ERROR: cannot stop existing instance on port ${port}; abort start" >&2
      return 1
    fi
  fi

  echo "Starting mao-server-ts on port ${port}..."
  bg_rotate_log "$log_file"
  mkdir -p "$log_dir"
  cd "$app_dir"
  export MAO_TS_PORT="$port"

  if [ -f dist/main.js ] && bg_start_port_via_systemd "$app_dir" "$port" "$log_file" "$pid_file"; then
    return 0
  fi

  if [ -f dist/main.js ]; then
    setsid nohup node dist/main.js >> "$log_file" 2>&1 </dev/null &
  else
    setsid nohup npx tsx src/main.ts >> "$log_file" 2>&1 </dev/null &
  fi
  echo $! > "$pid_file"
  disown 2>/dev/null || true
  echo "Started on port ${port} (PID: $(cat "$pid_file"))"
}

bg_wait_healthy() {
  local port="$1"
  local i code
  for i in $(seq 1 "$MAO_BLUE_GREEN_HEALTH_RETRIES"); do
    code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/api/swagger-ui.html" 2>/dev/null || echo 000)
    if [ "$code" = "200" ] || [ "$code" = "301" ] || [ "$code" = "302" ]; then
      echo "Health check passed on port ${port} (HTTP ${code})"
      return 0
    fi
    sleep "$MAO_BLUE_GREEN_HEALTH_INTERVAL_SEC"
  done
  echo "Health check failed on port ${port} after ${MAO_BLUE_GREEN_HEALTH_RETRIES} attempts" >&2
  return 1
}

bg_switch_nginx_upstream() {
  local port="$1"
  if [ ! -d "$(dirname "$MAO_NGINX_UPSTREAM_CONF")" ]; then
    echo "WARN: nginx conf dir missing, skip upstream switch (port ${port})"
    return 0
  fi
  local tmp="${MAO_NGINX_UPSTREAM_CONF}.tmp.$$"
  cat > "$tmp" <<EOF
upstream mao_backend {
    server 127.0.0.1:${port};
}
EOF
  if [ "$(id -u)" -eq 0 ]; then
    mv "$tmp" "$MAO_NGINX_UPSTREAM_CONF"
    nginx -t
    systemctl reload nginx
  else
    sudo mv "$tmp" "$MAO_NGINX_UPSTREAM_CONF"
    sudo nginx -t
    sudo systemctl reload nginx
  fi
  echo "Nginx upstream switched to port ${port}"
}

bg_write_drain_script() {
  local app_dir="$1"
  local old_port="$2"
  local new_port="$3"
  local script="$4"
  cat > "$script" <<EOS
#!/bin/bash
set -euo pipefail
echo "[\$(date -Iseconds)] drain: stopping port ${old_port} if active stays ${new_port}"
export BG_LIB_PATH="${BG_LIB_PATH}"
# shellcheck source=/dev/null
source "\$BG_LIB_PATH"
active="\$(bg_read_active_port)"
if [ "\$active" != "${new_port}" ]; then
  echo "Skip drain stop on ${old_port}: active port is \$active (expected ${new_port})"
  exit 0
fi
bg_stop_port "${app_dir}" "${old_port}"
bg_write_deploy_lock \$(date +%s) "${old_port}" "${new_port}" "drained"
EOS
  chmod +x "$script"
}

# Schedule drain via systemd timer (survives cloud shell session teardown).
bg_schedule_drain_systemd() {
  local unit="$1"
  local drain="$2"
  local script="$3"
  local drain_log="$4"
  command -v systemd-run >/dev/null 2>&1 || return 1
  systemd-run \
    --on-active="${drain}s" \
    --unit="$unit" \
    --collect \
    --property="StandardOutput=append:${drain_log}" \
    --property="StandardError=append:${drain_log}" \
    bash "$script" >/dev/null 2>&1
}

# Fallback: atd queue (also independent of caller process tree).
bg_schedule_drain_at() {
  local drain="$1"
  local script="$2"
  local drain_log="$3"
  local wrapper="${MAO_RUNTIME_DIR}/stop-old-backend-at.sh"
  command -v at >/dev/null 2>&1 || return 1
  if ! systemctl is-active atd >/dev/null 2>&1 && ! pgrep -x atd >/dev/null 2>&1; then
    return 1
  fi
  cat > "$wrapper" <<EOS
#!/bin/bash
set -euo pipefail
sleep ${drain}
bash "${script}"
EOS
  chmod +x "$wrapper"
  echo "bash ${wrapper} >> ${drain_log} 2>&1" | at now >/dev/null 2>&1
}

# Last resort: nohup sleep (may be killed when restart.sh runs inside cloud shell).
bg_schedule_drain_nohup() {
  local drain="$1"
  local script="$2"
  local drain_log="$3"
  setsid nohup bash -c "sleep ${drain}; exec bash '${script}'" >> "${drain_log}" 2>&1 </dev/null &
  disown 2>/dev/null || true
}

bg_schedule_stop_old() {
  local app_dir="$1"
  local old_port="$2"
  local new_port="$3"
  local drain="$4"
  local log_dir="$5"
  local drain_log="${log_dir}/blue-green-drain.log"
  local script="${MAO_RUNTIME_DIR}/stop-old-backend.sh"
  local unit="mao-backend-drain-${old_port}-$(date +%s)"
  local scheduler="nohup"

  mkdir -p "$log_dir"
  bg_write_drain_script "$app_dir" "$old_port" "$new_port" "$script"
  {
    echo "[$(date -Iseconds)] drain: scheduled stop port ${old_port} in ${drain}s if active stays ${new_port}"
  } >> "$drain_log"

  if bg_schedule_drain_systemd "$unit" "$drain" "$script" "$drain_log"; then
    scheduler="systemd"
  elif bg_schedule_drain_at "$drain" "$script" "$drain_log"; then
    scheduler="at"
  else
    bg_schedule_drain_nohup "$drain" "$script" "$drain_log"
  fi

  echo "Scheduled stop of old instance on port ${old_port} in ${drain}s via ${scheduler} (log: ${drain_log})"
}

# Main entry: blue-green deploy for backend-ts directory.
# Usage: BG_LIB_PATH=/path/to/blue-green.sh bg_deploy /opt/mao/backend-ts
bg_deploy() {
  local app_dir="$1"
  BG_LIB_PATH="${BG_LIB_PATH:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/blue-green.sh}"
  bg_ensure_runtime_dir
  bg_clear_stale_deploy_lock

  local flock_file="${MAO_RUNTIME_DIR}/deploy.flock"
  # Short-lived mutex only — must release before starting Node (FD inheritance bug).
  exec 9>"$flock_file"
  if ! flock -n 9; then
    echo "Another blue-green deploy is already in progress" >&2
    echo "If this is stale, remove ${flock_file} after confirming no restart.sh is running." >&2
    exit 1
  fi

  local env_file="${app_dir}/.env"
  if [ -f "$env_file" ]; then
    set -a
    # shellcheck source=/dev/null
    source "$env_file"
    set +a
  fi

  local log_dir="${MAO_LOG_DIR:-${app_dir}/logs}"
  mkdir -p "$log_dir"

  local current_port new_port started_at
  current_port="$(bg_read_active_port)"
  if [ "$current_port" = "$MAO_BLUE_GREEN_PORT_A" ]; then
    new_port="$MAO_BLUE_GREEN_PORT_B"
  else
    new_port="$MAO_BLUE_GREEN_PORT_A"
  fi

  bg_migrate_legacy_pid "$app_dir" "$current_port"
  started_at=$(date +%s)
  bg_write_deploy_lock "$started_at" "$current_port" "$new_port" "starting"

  # Release flock before any long-running / child backend process.
  exec 9>&-

  if bg_port_in_use "$current_port"; then
    echo "Current active port: ${current_port}"
    echo "Deploying new instance on port: ${new_port}"
    if ! bg_start_port "$app_dir" "$new_port" "$log_dir"; then
      bg_write_deploy_lock "$started_at" "$current_port" "$new_port" "failed"
      exit 1
    fi
    if ! bg_wait_healthy "$new_port"; then
      bg_stop_port "$app_dir" "$new_port" || echo "WARN: failed to stop unhealthy instance on ${new_port}" >&2
      bg_write_deploy_lock "$started_at" "$current_port" "$new_port" "failed"
      exit 1
    fi
    bg_switch_nginx_upstream "$new_port" || {
      bg_stop_port "$app_dir" "$new_port" || echo "WARN: failed to stop instance on ${new_port}" >&2
      bg_write_deploy_lock "$started_at" "$current_port" "$new_port" "failed"
      exit 1
    }
    bg_write_active_port "$new_port"
    bg_write_deploy_lock "$started_at" "$current_port" "$new_port" "switched"
    bg_schedule_stop_old "$app_dir" "$current_port" "$new_port" "$MAO_BLUE_GREEN_DRAIN_SEC" "$log_dir"
    echo "Blue-green deploy complete: traffic on ${new_port}, old instance on ${current_port} draining"
  else
    echo "No backend listening on ${current_port}; starting fresh on ${current_port}"
    if bg_port_in_use "$new_port"; then
      echo "Stopping orphan instance on alternate port ${new_port} (active port ${current_port} was down)"
      if ! bg_stop_port "$app_dir" "$new_port"; then
        bg_write_deploy_lock "$started_at" "$current_port" "$current_port" "failed"
        exit 1
      fi
    fi
    if ! bg_start_port "$app_dir" "$current_port" "$log_dir"; then
      bg_write_deploy_lock "$started_at" "$current_port" "$current_port" "failed"
      exit 1
    fi
    if ! bg_wait_healthy "$current_port"; then
      bg_stop_port "$app_dir" "$current_port" || echo "WARN: failed to stop unhealthy instance on ${current_port}" >&2
      bg_write_deploy_lock "$started_at" "$current_port" "$current_port" "failed"
      exit 1
    fi
    bg_switch_nginx_upstream "$current_port" || true
    bg_write_active_port "$current_port"
    bg_write_deploy_lock "$started_at" "$current_port" "$current_port" "started"
    echo "Backend started on port ${current_port}"
  fi
}
