#!/bin/sh
# Local opt-in hook. The reload program must verify readiness before returning.
set -eu
umask 077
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
"$RAYDECK_XRAY_BIN" run -test -config "$candidate" >&2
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
