#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
umask 077

fail() { printf '错误：%s\n' "$*" >&2; exit 1; }
command -v openssl >/dev/null || fail '缺少 openssl。'
docker compose version >/dev/null || fail '需要 Docker Compose 插件。'
docker info >/dev/null || fail '无法连接 Docker，请检查服务和当前用户权限。'

# Compose gives exported variables priority over .env. Refuse ambiguous inputs.
for key in $(sed -n 's/^\([A-Z_]*\)=.*/\1/p' .env.example) OVERLEAF_SECURE_COOKIE COMPOSE_FILE OVERLEAF_HOST_DATA_DIR OVERLEAF_DOCKER_GID OVERLEAF_FONT_MOUNT; do
  [[ ! -v "$key" ]] || fail "请先 unset $key，避免覆盖部署目录的 .env。"
done
source_file=.env
[[ -f .env ]] || source_file=.env.example
tmp=$(mktemp .env.tmp.XXXXXXXX)
trap 'rm -f -- "$tmp"' EXIT
# Regenerate only the derived settings. Never execute .env as shell code.
awk '!/^(COMPOSE_FILE|OVERLEAF_HOST_DATA_DIR|OVERLEAF_DOCKER_GID|OVERLEAF_FONT_MOUNT)=/' "$source_file" > "$tmp"
settings=$(docker compose --env-file "$tmp" -f - config --environment <<<'services: {}' |
  awk '/^(DATA_DIR|ENABLE_GIT_BRIDGE|ENABLE_SANDBOX|OVERLEAF_(INVITE_TOKEN|SESSION|OAUTH_TOKEN)_SECRET)=/')
get_setting() { awk -v k="$1" 'index($0,k "=")==1 { print substr($0,length(k)+2) }' <<< "$settings"; }

data=$(get_setting DATA_DIR)
[[ $data == /* || $data == ./* ]] || fail 'DATA_DIR 必须是绝对路径或以 ./ 开头。'
files=docker-compose.yml
case "$(get_setting ENABLE_GIT_BRIDGE)" in
  true) files+=:docker-compose.git-bridge.yml ;;
  false) ;;
  *) fail 'ENABLE_GIT_BRIDGE 必须为 true 或 false。' ;;
esac
sandbox=$(get_setting ENABLE_SANDBOX)
case "$sandbox" in
  true)
    [[ $(uname -s) == Linux && -S /var/run/docker.sock ]] || fail '沙箱需要本机 Linux 的 /var/run/docker.sock。'
    files+=:docker-compose.sandbox.yml ;;
  false) ;;
  *) fail 'ENABLE_SANDBOX 必须为 true 或 false。' ;;
esac

for key in OVERLEAF_INVITE_TOKEN_SECRET OVERLEAF_SESSION_SECRET OVERLEAF_OAUTH_TOKEN_SECRET; do
  value=$(get_setting "$key")
  if [[ -z $value ]]; then
    [[ ! -d "$data/mongodb" ]] || fail "已有数据库目录但缺少 $key，请恢复备份的 .env。"
    value=$(openssl rand -hex 32)
    sed -i -E "/^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*=/d" "$tmp"
    printf '%s=%s\n' "$key" "$value" >> "$tmp"
  elif (( ${#value} < 16 )); then
    fail "$key 长度不足 16 个字符。"
  fi
done

mkdir -p -- "$data"
mkdir -p -m 755 winfonts
printf 'COMPOSE_FILE=%s\n' "$files" >> "$tmp"
if [[ $sandbox == true ]]; then
  host_dir=$(cd "$data" && pwd -P)
  [[ $host_dir != *"'"* && $host_dir != *:* ]] || fail "沙箱数据路径不能包含单引号或冒号。"
  printf "OVERLEAF_HOST_DATA_DIR='%s/overleaf/data'\n" "$host_dir" >> "$tmp"
  printf 'OVERLEAF_DOCKER_GID=%s\n' "$(stat -c '%g' /var/run/docker.sock)" >> "$tmp"
  fonts="$(pwd -P)/winfonts"
  [[ $fonts != *"'"* && $fonts != *'"'* && $fonts != *'\'* && $fonts != *[[:cntrl:]]* ]] ||
    fail '沙箱部署路径不能包含引号、反斜杠或控制字符。'
  printf "OVERLEAF_FONT_MOUNT='%s'\n" \
    "{\"Type\":\"bind\",\"Source\":\"$fonts\",\"Target\":\"/usr/local/share/fonts/winfonts\",\"ReadOnly\":true}" >> "$tmp"
fi
docker compose --env-file "$tmp" config --quiet
mv -- "$tmp" .env
printf '已验证 %s，密钥保存在 .env，请妥善备份。\n' "$files"
if [[ -z $(find winfonts -type f \( -iname '*.ttf' -o -iname '*.ttc' -o -iname '*.otf' \) -print -quit) ]]; then
  printf '%s\n' '可选：如需 Windows 字体，请自行从有权使用的 Windows 系统的 C:\Windows\Fonts 提取 .ttf、.ttc 或 .otf 文件，放入 ./winfonts/。无需使用时可留空。'
fi
printf '启动命令：docker compose up -d --wait --remove-orphans\n'
