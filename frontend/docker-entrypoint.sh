#!/bin/sh
set -eu

ENV_JS="/usr/share/nginx/html/assets/env.js"
NGINX_CONF="/etc/nginx/conf.d/default.conf"
API_ORIGIN="${EQUINOX_API_ORIGIN:-}"

mkdir -p "$(dirname "$ENV_JS")"

if [ -n "$API_ORIGIN" ] && [ "$API_ORIGIN" != "same-origin" ]; then
  # Validar origen estricto sin rutas, credenciales, comillas ni separadores CSP
  if ! printf '%s' "$API_ORIGIN" | grep -Eq '^(https://[A-Za-z0-9.-]+(:[0-9]+)?|http://(localhost|127\.0\.0\.1)(:[0-9]+)?)$'; then
    echo "ERROR: EQUINOX_API_ORIGIN inválido para CSP/env.js: $API_ORIGIN" >&2
    exit 1
  fi
  printf 'window.__EQUINOX_API_ORIGIN__ = "%s";\n' "$API_ORIGIN" > "$ENV_JS"
  if [ -w "$NGINX_CONF" ]; then
    sed -i "s|connect-src 'self';|connect-src 'self' $API_ORIGIN;|g" "$NGINX_CONF"
  fi
else
  printf 'window.__EQUINOX_API_ORIGIN__ = window.location.origin;\n' > "$ENV_JS"
fi
