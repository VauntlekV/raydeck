#!/bin/sh
# Local opt-in hook. The reload program must verify readiness before returning.
set -eu
umask 077
test_config() {
    # A user namespace may see the host's systemd directory without host privileges.
    if [ "$(id -u)" = 0 ] && [ -d /run/systemd/system ] && command -v systemd-run >/dev/null &&
        ! awk '$1 == 0 && ($2 != 0 || $3 == 1) { mapped=1 } END { exit !mapped }' /proc/self/uid_map; then
        systemd-run --pipe --wait --quiet \
            -p DynamicUser=yes -p NoNewPrivileges=yes -p ProtectSystem=strict \
            -p ProtectHome=yes -p PrivateTmp=yes -p RuntimeMaxSec=30s -p TimeoutStopSec=1s \
            -p "LoadCredential=config.json:$2" \
            --setenv="XRAY_LOCATION_ASSET=${XRAY_LOCATION_ASSET:-${1%/*}}" \
            /bin/sh -c 'exec "$1" run -test -config "$CREDENTIALS_DIRECTORY/config.json"' sh "$1" </dev/null
    else
        timeout 30 "$1" run -test -config "$2"
    fi
}
if [ "${1:-}" = --test-config ]; then
    test_config "$2" "$3"
    exit 0
fi
: "${RAYDECK_CONFIG_DIR:?}" "${RAYDECK_XRAY_BIN:?}" "${RAYDECK_RELOAD:?}"
case "${1:-}" in recover) ;; ''|*[!0-9]*) exit 1;; esac
cd "$RAYDECK_CONFIG_DIR"
exec 9>publish.lock
flock -x 9
# Recover an interrupted attempt before processing a retry.
if test -f rollback.json; then
    cp rollback.json restore.tmp
    mv -f restore.tmp config.json
    "$RAYDECK_RELOAD"
    unlink rollback.json
fi
if test "$1" = recover; then exit 0; fi
test -f config.json
candidate=$(mktemp ./candidate.XXXXXXXX.json)
trap 'unlink "$candidate" 2>/dev/null || true' EXIT
cat >"$candidate"
if test -f applied; then
    version=$(cat applied)
    if test "$version" -eq "$1"; then
        cmp -s "$candidate" config.json
        exit $?
    fi
    test "$version" -lt "$1"
fi
test_config "$RAYDECK_XRAY_BIN" "$PWD/${candidate#./}" >&2
if test -n "${RAYDECK_PORT_CHECK:-}"; then
    "$RAYDECK_PORT_CHECK" -check-config-ports "$candidate"
fi
cp config.json previous.tmp
mv -f previous.tmp rollback.json
mv -f "$candidate" config.json
if "$RAYDECK_RELOAD"; then
    unlink rollback.json
    printf '%s\n' "$1" >version.tmp
    mv -f version.tmp applied
    exit 0
fi
cp rollback.json restore.tmp
mv -f restore.tmp config.json
"$RAYDECK_RELOAD"
unlink rollback.json
exit 1
