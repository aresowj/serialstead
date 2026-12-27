#!/usr/bin/env bash
set -euo pipefail

[[ "$WORKER_NAME" == serialstead-demo && -n "$APP_NAME" ]]
[[ "$DEPLOY_HOSTNAME" =~ ^serialstead-demo\.[a-z0-9.-]+$ ]] || {
  echo "Expected a serialstead-demo subdomain" >&2
  exit 1
}

config=$(mktemp ./wrangler.demo.XXXXXXXX.json)
trap 'rm -f "$config"' EXIT
jq --arg host "$DEPLOY_HOSTNAME" \
  '.workers_dev = false | .routes = [{pattern: $host, custom_domain: true}]' \
  wrangler.demo.json > "$config"
npx wrangler deploy --config "$config" --name "$WORKER_NAME" --var "APP_NAME:$APP_NAME"
