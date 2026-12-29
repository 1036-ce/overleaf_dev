#!/bin/sh

set -e

## Generate nginx config files from templates,
## with environment variables substituted

nginx_dir='/etc/nginx'
nginx_templates_dir="${nginx_dir}/templates"

if ! [ -d "${nginx_templates_dir}" ]; then
  echo "Nginx: no template directory found, skipping"
  exit 0
fi

nginx_template_file="${nginx_templates_dir}/nginx.conf.template"
nginx_config_file="${nginx_dir}/nginx.conf"

if [ -f "${nginx_template_file}" ]; then
  export NGINX_KEEPALIVE_TIMEOUT="${NGINX_KEEPALIVE_TIMEOUT:-65}"
  export NGINX_WORKER_CONNECTIONS="${NGINX_WORKER_CONNECTIONS:-768}"
  export NGINX_WORKER_PROCESSES="${NGINX_WORKER_PROCESSES:-4}"

  echo "Nginx: generating config file from template"

  # Note the single-quotes, they are important.
  # This is a pass-list of env-vars that envsubst
  # should operate on.
  # shellcheck disable=SC2016
  envsubst '
    ${NGINX_KEEPALIVE_TIMEOUT}
    ${NGINX_WORKER_CONNECTIONS}
    ${NGINX_WORKER_PROCESSES}
  ' \
    < "${nginx_template_file}" \
    > "${nginx_config_file}"

  vhost_extras_dir="${nginx_dir}/vhost-extras/overleaf"
  git_bridge_conf="${vhost_extras_dir}/git-bridge.conf"
  mkdir -p "${vhost_extras_dir}"

  if [ "${ENABLE_GIT_BRIDGE:-false}" = "true" ]; then
    git_bridge_url="${OVERLEAF_GIT_BRIDGE_URL:-http://git-bridge:8000}"
    git_bridge_url="${git_bridge_url%/}"
    if ! printf '%s\n' "${git_bridge_url}" | grep -Eq '^https?://[A-Za-z0-9._:-]+$'; then
      echo "Nginx: invalid OVERLEAF_GIT_BRIDGE_URL: ${git_bridge_url}" >&2
      exit 1
    fi
    dns_resolver="${NGINX_DNS_RESOLVER:-}"
    if [ -z "${dns_resolver}" ] && [ -r /etc/resolv.conf ]; then
      dns_resolver="$(awk '/^nameserver[[:space:]]+/ { print $2; exit }' /etc/resolv.conf)"
    fi
    dns_resolver="${dns_resolver:-127.0.0.11}"
    case "${dns_resolver}" in
      \[*\]) ;;
      *:*:*) dns_resolver="[${dns_resolver}]" ;;
    esac
    echo "Nginx: enabling /git/ proxy to ${git_bridge_url} (resolver ${dns_resolver})"
    cat > "${git_bridge_conf}" <<EOF
location ^~ /git/ {
	location ~* "^/git/[0-9a-f]{24}(?:\.git)?(?:/.*)?\$" {
		resolver ${dns_resolver} ipv6=off valid=30s;
		set \$git_bridge_upstream "${git_bridge_url}";
		rewrite ^/git/(.*)\$ /\$1 break;
		proxy_pass \$git_bridge_upstream;
		proxy_http_version 1.1;
		proxy_set_header Host \$http_host;
		proxy_set_header X-Forwarded-Host \$http_host;
		proxy_set_header X-Forwarded-Proto \$scheme;
		proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
		proxy_set_header X-Real-IP \$remote_addr;
		proxy_request_buffering off;
		proxy_buffering off;
		client_max_body_size 500m;
		proxy_read_timeout 10m;
		proxy_send_timeout 10m;
	}
	return 404;
}
EOF
  else
    rm -f "${git_bridge_conf}"
  fi

  echo "Checking Nginx config"
  nginx -t

  echo "Nginx: reloading config"
  service nginx reload
fi
