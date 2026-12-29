#!/bin/bash
set -euo pipefail

# Render /conf/runtime.json from environment variables with safe JSON escaping
# and validation so ${VAR:-default} defaults work without external tools.
ROOT_DIR="${GIT_BRIDGE_ROOT_DIR:-/var/lib/git-bridge}"
mkdir -p "$ROOT_DIR" /conf

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

validate_uint() {
  local name="$1"
  local val="$2"
  if [[ ! "$val" =~ ^[0-9]+$ ]]; then
    echo "Invalid non-negative integer for ${name}: ${val}" >&2
    exit 1
  fi
}

validate_bool() {
  local name="$1"
  local val="$2"
  if [[ "$val" != "true" && "$val" != "false" ]]; then
    echo "Invalid boolean for ${name}: ${val}" >&2
    exit 1
  fi
}

PORT="${GIT_BRIDGE_PORT:-8000}"
BIND_IP="$(json_escape "${GIT_BRIDGE_BIND_IP:-0.0.0.0}")"
# Align above git-bridge's 360s PostbackPromise timeout and below Nginx's 10m proxy timeout
IDLE_TIMEOUT="${GIT_BRIDGE_IDLE_TIMEOUT:-420000}"
ROOT_DIR_ESC="$(json_escape "$ROOT_DIR")"
ALLOWED_CORS_ORIGINS="$(json_escape "${GIT_BRIDGE_ALLOWED_CORS_ORIGINS:-http://localhost}")"
API_BASE_URL="$(json_escape "${GIT_BRIDGE_API_BASE_URL:-http://sharelatex/api/v0}")"
POSTBACK_BASE_URL="$(json_escape "${GIT_BRIDGE_POSTBACK_BASE_URL:-http://git-bridge:8000}")"
SERVICE_NAME="$(json_escape "${GIT_BRIDGE_SERVICE_NAME:-Overleaf}")"
OAUTH2_SERVER="$(json_escape "${GIT_BRIDGE_OAUTH2_SERVER:-http://sharelatex}")"
USER_PASSWORD_ENABLED="${GIT_BRIDGE_USER_PASSWORD_ENABLED:-false}"
MAX_FILE_NUM="${GIT_BRIDGE_REPOSTORE_MAX_FILE_NUM:-2000}"
MAX_FILE_SIZE="${GIT_BRIDGE_REPOSTORE_MAX_FILE_SIZE:-52428800}"
SWAPSTORE_TYPE="$(json_escape "${GIT_BRIDGE_SWAPSTORE_TYPE:-noop}")"
SWAPSTORE_AWS_ACCESS_KEY="$(json_escape "${GIT_BRIDGE_SWAPSTORE_AWS_ACCESS_KEY:-}")"
SWAPSTORE_AWS_SECRET="$(json_escape "${GIT_BRIDGE_SWAPSTORE_AWS_SECRET:-}")"
SWAPSTORE_S3_BUCKET_NAME="$(json_escape "${GIT_BRIDGE_SWAPSTORE_S3_BUCKET_NAME:-}")"
SWAPSTORE_AWS_REGION="$(json_escape "${GIT_BRIDGE_SWAPSTORE_AWS_REGION:-us-east-1}")"
SWAPSTORE_AWS_ENDPOINT="$(json_escape "${GIT_BRIDGE_SWAPSTORE_AWS_ENDPOINT:-}")"
SWAPJOB_MIN_PROJECTS="${GIT_BRIDGE_SWAPJOB_MIN_PROJECTS:-50}"
SWAPJOB_LOW_GIB="${GIT_BRIDGE_SWAPJOB_LOW_GIB:-128}"
SWAPJOB_HIGH_GIB="${GIT_BRIDGE_SWAPJOB_HIGH_GIB:-256}"
SWAPJOB_INTERVAL_MILLIS="${GIT_BRIDGE_SWAPJOB_INTERVAL_MILLIS:-3600000}"
SWAPJOB_COMPRESSION_METHOD="$(json_escape "${GIT_BRIDGE_SWAPJOB_COMPRESSION_METHOD:-gzip}")"
SQLITE_HEAP_LIMIT_BYTES="${GIT_BRIDGE_SQLITE_HEAP_LIMIT_BYTES:-67108864}"

validate_uint GIT_BRIDGE_PORT "$PORT"
validate_uint GIT_BRIDGE_IDLE_TIMEOUT "$IDLE_TIMEOUT"
validate_bool GIT_BRIDGE_USER_PASSWORD_ENABLED "$USER_PASSWORD_ENABLED"
validate_uint GIT_BRIDGE_REPOSTORE_MAX_FILE_NUM "$MAX_FILE_NUM"
validate_uint GIT_BRIDGE_REPOSTORE_MAX_FILE_SIZE "$MAX_FILE_SIZE"
validate_uint GIT_BRIDGE_SWAPJOB_MIN_PROJECTS "$SWAPJOB_MIN_PROJECTS"
validate_uint GIT_BRIDGE_SWAPJOB_LOW_GIB "$SWAPJOB_LOW_GIB"
validate_uint GIT_BRIDGE_SWAPJOB_HIGH_GIB "$SWAPJOB_HIGH_GIB"
validate_uint GIT_BRIDGE_SWAPJOB_INTERVAL_MILLIS "$SWAPJOB_INTERVAL_MILLIS"
validate_uint GIT_BRIDGE_SQLITE_HEAP_LIMIT_BYTES "$SQLITE_HEAP_LIMIT_BYTES"

umask 077
cat > /conf/runtime.json <<EOF
{
  "port": ${PORT},
  "bindIp": "${BIND_IP}",
  "idleTimeout": ${IDLE_TIMEOUT},
  "rootGitDirectory": "${ROOT_DIR_ESC}",
  "allowedCorsOrigins": "${ALLOWED_CORS_ORIGINS}",
  "apiBaseUrl": "${API_BASE_URL}",
  "postbackBaseUrl": "${POSTBACK_BASE_URL}",
  "serviceName": "${SERVICE_NAME}",
  "oauth2Server": "${OAUTH2_SERVER}",
  "userPasswordEnabled": ${USER_PASSWORD_ENABLED},
  "repoStore": {
    "maxFileNum": ${MAX_FILE_NUM},
    "maxFileSize": ${MAX_FILE_SIZE}
  },
  "swapStore": {
    "type": "${SWAPSTORE_TYPE}",
    "awsAccessKey": "${SWAPSTORE_AWS_ACCESS_KEY}",
    "awsSecret": "${SWAPSTORE_AWS_SECRET}",
    "s3BucketName": "${SWAPSTORE_S3_BUCKET_NAME}",
    "awsRegion": "${SWAPSTORE_AWS_REGION}",
    "awsEndpoint": "${SWAPSTORE_AWS_ENDPOINT}"
  },
  "swapJob": {
    "minProjects": ${SWAPJOB_MIN_PROJECTS},
    "lowGiB": ${SWAPJOB_LOW_GIB},
    "highGiB": ${SWAPJOB_HIGH_GIB},
    "intervalMillis": ${SWAPJOB_INTERVAL_MILLIS},
    "compressionMethod": "${SWAPJOB_COMPRESSION_METHOD}"
  },
  "sqliteHeapLimitBytes": ${SQLITE_HEAP_LIMIT_BYTES}
}
EOF
chmod 600 /conf/runtime.json

if [ "$(id -u)" = "0" ]; then
  chown gitbridge:gitbridge /conf /conf/runtime.json
  target_owner="$(id -u gitbridge):$(id -g gitbridge)"
  if [ "$(stat -c '%u:%g' "$ROOT_DIR")" != "$target_owner" ]; then
    chown -R gitbridge:gitbridge "$ROOT_DIR"
  fi
fi

if [ -z "${GIT_BRIDGE_JVM_ARGS:-}" ]; then
  GIT_BRIDGE_JVM_ARGS="-XX:+UseContainerSupport -XX:MaxRAMPercentage=50.0 -XX:+ExitOnOutOfMemoryError"
fi

if [ "$(id -u)" = "0" ]; then
  # shellcheck disable=SC2086
  exec setpriv --reuid=gitbridge --regid=gitbridge --init-groups \
    java $GIT_BRIDGE_JVM_ARGS -jar /git-bridge.jar /conf/runtime.json
else
  # shellcheck disable=SC2086
  exec java $GIT_BRIDGE_JVM_ARGS -jar /git-bridge.jar /conf/runtime.json
fi
