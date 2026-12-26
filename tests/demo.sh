#!/bin/sh
set -eu
umask 077
bin/raydeck-controller &
controller=$!
trap 'kill "$controller" ${agent:-} 2>/dev/null || true' EXIT
trap 'exit 0' INT TERM
sleep 1
kill -0 "$controller"
RAYDECK_GEO_DISABLE=1 bin/raydeck-agent &
agent=$!
wait "$controller"
