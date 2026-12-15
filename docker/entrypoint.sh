#!/bin/bash
# Mao 后端容器入口：首次启动自动生成并持久化安全密钥，随后启动后端。
# 密钥写入 ${MAO_SECRETS_DIR}（挂载卷）——容器重建/升级后沿用同一份密钥，
# 避免已加密数据（system_setting 密文、Git 凭据等）无法解密。
# 用 bash：gen_secret 用到 ${!name} 间接展开（POSIX dash 不支持）。
set -eu

SECRETS_DIR="${MAO_SECRETS_DIR:-/opt/mao-data/secrets}"
mkdir -p "$SECRETS_DIR"

gen_secret() {
  name="$1"
  file="$SECRETS_DIR/$name"
  if [ -s "$file" ]; then
    # 已有密钥：优先用卷里的（防止 compose 侧换值导致旧密文解不开）
    export "$name=$(cat "$file")"
  elif [ -n "${!name:-}" ]; then
    # compose 显式给了密钥：落盘并使用
    printf '%s\n' "${!name}" > "$file"
    chmod 600 "$file"
  else
    # 自动生成
    generated="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
    printf '%s\n' "$generated" > "$file"
    chmod 600 "$file"
    export "$name=$generated"
  fi
}

gen_secret JWT_SECRET
gen_secret SETTINGS_SECRET
gen_secret APP_GIT_CREDENTIAL_SECRET
gen_secret APP_NOTIFICATION_WEBHOOK_SECRET
gen_secret APP_MCP_SECRET
# IM 机器人通道加密密钥：管理后台保存飞书 / 钉钉机器人 App Secret 时必需，
# 缺失会报「后端未配置 APP_FEISHU_BOT_SECRET / APP_DINGTALK_BOT_SECRET」。
# 与其他密钥一并自举持久化，部署完即可直接在管理后台添加机器人，无需手工补配。
# 注意：一经使用不可更换（旧密文解不开）；两个密钥不得复用。
gen_secret APP_FEISHU_BOT_SECRET
gen_secret APP_DINGTALK_BOT_SECRET

# 数据目录兜底（挂载卷根目录已存在，这里只建子目录，便于自定义挂载时少踩坑）
for dir in \
  "${WORKSPACE_ROOT:-/opt/mao-data/workspace}" \
  "${SKILLS_DIR:-/opt/mao-data/skills}" \
  "${USER_SKILLS_DIR:-/opt/mao-data/userskills}" \
  "${SKILL_VIEWS_DIR:-/opt/mao-data/skill-views}" \
  "${FILE_UPLOAD_DIR:-/opt/mao-data/uploads}" \
  "${MAO_RUNTIME_DIR:-/opt/mao-data/runtime}" \
  "${MAO_USER_HOME_DIR:-/opt/mao-data/users}" \
  "${MAO_SHARE_DIR:-/opt/mao-data/share}" \
  "${FILE_SEND_DIR:-/opt/mao-data/send-files}"; do
  mkdir -p "$dir"
done
# SKILLS_DIR 不得与内置根 /opt/mao/skills 重叠（启动校验会拒绝）
if [ -d "${SKILLS_DIR:-/opt/mao-data/skills}/builtin.json" ]; then
  echo "ERROR: SKILLS_DIR must not be the builtin skills root" >&2
  exit 1
fi

exec "$@"
