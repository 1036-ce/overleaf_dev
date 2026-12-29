#!/bin/bash
set -euo pipefail

# Render /conf/runtime.json from /envsubst_template.json with validated,
# JSON-escaped environment variables so the template remains the single source
# of truth while honoring ${VAR:-default} semantics.
TEMPLATE_FILE="${GIT_BRIDGE_CONFIG_TEMPLATE:-/envsubst_template.json}"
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

export GIT_BRIDGE_PORT="${GIT_BRIDGE_PORT:-8000}"
export GIT_BRIDGE_BIND_IP="$(json_escape "${GIT_BRIDGE_BIND_IP:-0.0.0.0}")"
# Align above git-bridge's 360s PostbackPromise timeout and below Nginx's 10m proxy timeout
export GIT_BRIDGE_IDLE_TIMEOUT="${GIT_BRIDGE_IDLE_TIMEOUT:-420000}"
export GIT_BRIDGE_ROOT_DIR="$(json_escape "$ROOT_DIR")"
export GIT_BRIDGE_ALLOWED_CORS_ORIGINS="$(json_escape "${GIT_BRIDGE_ALLOWED_CORS_ORIGINS:-http://localhost}")"
export GIT_BRIDGE_API_BASE_URL="$(json_escape "${GIT_BRIDGE_API_BASE_URL:-http://sharelatex/api/v0}")"
export GIT_BRIDGE_POSTBACK_BASE_URL="$(json_escape "${GIT_BRIDGE_POSTBACK_BASE_URL:-http://git-bridge:8000}")"
export GIT_BRIDGE_SERVICE_NAME="$(json_escape "${GIT_BRIDGE_SERVICE_NAME:-Overleaf}")"
export GIT_BRIDGE_OAUTH2_SERVER="$(json_escape "${GIT_BRIDGE_OAUTH2_SERVER:-http://sharelatex}")"
export GIT_BRIDGE_USER_PASSWORD_ENABLED="${GIT_BRIDGE_USER_PASSWORD_ENABLED:-false}"
export GIT_BRIDGE_REPOSTORE_MAX_FILE_NUM="${GIT_BRIDGE_REPOSTORE_MAX_FILE_NUM:-2000}"
export GIT_BRIDGE_REPOSTORE_MAX_FILE_SIZE="${GIT_BRIDGE_REPOSTORE_MAX_FILE_SIZE:-52428800}"
export GIT_BRIDGE_SWAPSTORE_TYPE="$(json_escape "${GIT_BRIDGE_SWAPSTORE_TYPE:-noop}")"
export GIT_BRIDGE_SWAPSTORE_AWS_ACCESS_KEY="$(json_escape "${GIT_BRIDGE_SWAPSTORE_AWS_ACCESS_KEY:-}")"
export GIT_BRIDGE_SWAPSTORE_AWS_SECRET="$(json_escape "${GIT_BRIDGE_SWAPSTORE_AWS_SECRET:-}")"
export GIT_BRIDGE_SWAPSTORE_S3_BUCKET_NAME="$(json_escape "${GIT_BRIDGE_SWAPSTORE_S3_BUCKET_NAME:-}")"
export GIT_BRIDGE_SWAPSTORE_AWS_REGION="$(json_escape "${GIT_BRIDGE_SWAPSTORE_AWS_REGION:-us-east-1}")"
export GIT_BRIDGE_SWAPSTORE_AWS_ENDPOINT="$(json_escape "${GIT_BRIDGE_SWAPSTORE_AWS_ENDPOINT:-}")"
export GIT_BRIDGE_SWAPJOB_MIN_PROJECTS="${GIT_BRIDGE_SWAPJOB_MIN_PROJECTS:-50}"
export GIT_BRIDGE_SWAPJOB_LOW_GIB="${GIT_BRIDGE_SWAPJOB_LOW_GIB:-128}"
export GIT_BRIDGE_SWAPJOB_HIGH_GIB="${GIT_BRIDGE_SWAPJOB_HIGH_GIB:-256}"
export GIT_BRIDGE_SWAPJOB_INTERVAL_MILLIS="${GIT_BRIDGE_SWAPJOB_INTERVAL_MILLIS:-3600000}"
export GIT_BRIDGE_SWAPJOB_COMPRESSION_METHOD="$(json_escape "${GIT_BRIDGE_SWAPJOB_COMPRESSION_METHOD:-gzip}")"
export GIT_BRIDGE_SQLITE_HEAP_LIMIT_BYTES="${GIT_BRIDGE_SQLITE_HEAP_LIMIT_BYTES:-67108864}"

validate_uint GIT_BRIDGE_PORT "$GIT_BRIDGE_PORT"
validate_uint GIT_BRIDGE_IDLE_TIMEOUT "$GIT_BRIDGE_IDLE_TIMEOUT"
validate_bool GIT_BRIDGE_USER_PASSWORD_ENABLED "$GIT_BRIDGE_USER_PASSWORD_ENABLED"
validate_uint GIT_BRIDGE_REPOSTORE_MAX_FILE_NUM "$GIT_BRIDGE_REPOSTORE_MAX_FILE_NUM"
validate_uint GIT_BRIDGE_REPOSTORE_MAX_FILE_SIZE "$GIT_BRIDGE_REPOSTORE_MAX_FILE_SIZE"
validate_uint GIT_BRIDGE_SWAPJOB_MIN_PROJECTS "$GIT_BRIDGE_SWAPJOB_MIN_PROJECTS"
validate_uint GIT_BRIDGE_SWAPJOB_LOW_GIB "$GIT_BRIDGE_SWAPJOB_LOW_GIB"
validate_uint GIT_BRIDGE_SWAPJOB_HIGH_GIB "$GIT_BRIDGE_SWAPJOB_HIGH_GIB"
validate_uint GIT_BRIDGE_SWAPJOB_INTERVAL_MILLIS "$GIT_BRIDGE_SWAPJOB_INTERVAL_MILLIS"
validate_uint GIT_BRIDGE_SQLITE_HEAP_LIMIT_BYTES "$GIT_BRIDGE_SQLITE_HEAP_LIMIT_BYTES"

umask 077
perl -pe 's/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/(defined $ENV{$1} && length($ENV{$1})) ? $ENV{$1} : (defined $2 ? $2 : "")/ge' \
  "$TEMPLATE_FILE" > /conf/runtime.json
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
