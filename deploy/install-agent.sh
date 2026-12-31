#!/bin/sh
# Render with deploy/build-distribution.sh. Invitation is read from stdin only.
set -eu
umask 077
fail() { echo "$1" >&2; exit 1; }
[ "$(id -u)" = 0 ] && [ "$(uname -s)" = Linux ] || fail '需要 Linux root'
case "$(uname -m)" in
 x86_64) arch=amd64; digest=@AMD64@; xr=64; checksum=70d9c5eaee8950b117c1a00ee118ae1e65d3bfd4217c7447a4b37b0cb9d7d34e ;;
 aarch64|arm64) arch=arm64; digest=@ARM64@; xr=arm64-v8a; checksum=8285bb6947cd549abdee391ec022860bdf1230a410b4fc57bd2ecbedbe9c4bd6 ;;
 *) fail '只支持 x86_64 或 ARM64' ;;
esac
for tool in curl gzip sha256sum flock ss systemctl; do command -v "$tool" >/dev/null || fail "请安装 $tool"; done
[ -d /run/systemd/system ] || fail '需要 systemd'
base=/opt/raydeck-agent
units=/etc/systemd/system
exec 9>/run/raydeck-install.lock
flock -n 9 || fail '安装正在进行'
for path in "$base" "$units/raydeck-agent.service" "$units/raydeck-xray.service"; do
 [ ! -e "$path" ] && [ ! -L "$path" ] || fail "已有 $path，未覆盖"
done
for service in raydeck-agent raydeck-xray; do
 [ "$(systemctl show -p LoadState --value "$service.service")" = not-found ] || fail "已有 $service 服务"
done
IFS= read -r invite || fail '需要主控生成的完整命令'
case "$invite" in ''|*[!A-Za-z0-9_-]*) fail '接入命令无效';; esac
if ! command -v unzip >/dev/null; then
 if command -v apt-get >/dev/null; then apt-get update -qq && apt-get install -y --no-install-recommends unzip
 elif command -v dnf >/dev/null; then dnf install -y unzip
 else fail '请安装 unzip'; fi
fi
tmp=$(mktemp -d /opt/.raydeck-XXXXXXXX)
trap 'rm -f "$tmp/pkg.gz" "$tmp/xr.zip" "$tmp/xray" "$tmp/geoip.dat" "$tmp/geosite.dat" "$tmp/raydeck-agent"; rmdir "$tmp" 2>/dev/null || true' EXIT
cd "$tmp"
repo='@REPO@'
tag='@TAG@'
if [ "$tag" = latest ]; then
 pkg_url="https://github.com/$repo/releases/latest/download/agent-$arch.gz"
else
 pkg_url="https://github.com/$repo/releases/download/$tag/agent-$arch.gz"
fi
curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 "$pkg_url" -o pkg.gz
echo "$digest  pkg.gz" | sha256sum -c -
gzip -dc pkg.gz >raydeck-agent
curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 "https://github.com/XTLS/Xray-core/releases/download/v26.12.22/Xray-linux-$xr.zip" -o xr.zip
echo "$checksum  xr.zip" | sha256sum -c -
unzip -p xr.zip xray >xray
for asset in geoip.dat geosite.dat; do
 if unzip -Z1 xr.zip "$asset" >/dev/null 2>&1; then
  unzip -p xr.zip "$asset" >"$asset"
  chmod 644 "$asset"
 fi
done
chmod 755 xray raydeck-agent
./raydeck-agent -check-ports
printf '%s\n' "$invite" | ./raydeck-agent -enroll
unset invite
rm -f pkg.gz xr.zip
mkdir core
cat >local/managed.json <<'JSON'
{"port":19085,"inbounds":[{"tag":"raydeck-in","exit":"direct","level":0,"flow":""}]}
JSON
cat >core/config.json <<'JSON'
{
  "api":{"tag":"api","listen":"127.0.0.1:19085","services":["StatsService","HandlerService"]},
  "stats":{},
  "policy":{"levels":{"0":{"statsUserUplink":true,"statsUserDownlink":true,"statsUserOnline":true}}},
  "inbounds":[],
  "outbounds":[{"protocol":"freedom","tag":"direct"},{"protocol":"blackhole","tag":"block"}],
  "routing":{"domainStrategy":"IPIfNonMatch","rules":[
    {"type":"field","ruleTag":"raydeck:default-block-bt","outboundTag":"block","protocol":["bittorrent"]},
    {"type":"field","ruleTag":"raydeck:default-block-mail","outboundTag":"block","port":"25,465,587,2525"},
    {"type":"field","ruleTag":"raydeck:default-block-private:domain","outboundTag":"block","domain":["localhost","domain:local","domain:lan"]},
    {"type":"field","ruleTag":"raydeck:default-block-private","outboundTag":"block","ip":["0.0.0.0/8","10.0.0.0/8","100.64.0.0/10","127.0.0.0/8","169.254.0.0/16","172.16.0.0/12","192.0.0.0/24","192.168.0.0/16","224.0.0.0/4","240.0.0.0/4","::1/128","fc00::/7","fe80::/10"]}
  ]}
}
JSON
cat >publish <<'HOOK'
@PUBLISH@
HOOK
chmod 711 "$tmp"
sh ./publish --test-config "$PWD/xray" "$PWD/core/config.json"
cat >reload <<'HOOK'
#!/bin/sh
set -eu
systemctl restart raydeck-xray.service
cd /opt/raydeck-agent
exec ./ready
HOOK
cat >ready <<'HOOK'
#!/bin/sh
set -eu
for i in 1 2 3 4 5; do
 if RAYDECK_CONFIG_DIR="$PWD/core" ./raydeck-agent -check-xray -managed-xray local/managed.json 2>/dev/null; then exit 0;fi
 sleep 1
done
exit 1
HOOK
chmod 700 publish reload ready
cat >xray.service <<'UNIT'
[Unit]
Description=Raydeck dedicated Xray
StartLimitIntervalSec=0
After=network.target
[Service]
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
LoadCredential=config.json:/opt/raydeck-agent/core/config.json
ExecStart=/opt/raydeck-agent/xray run -config %d/config.json
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
{
cat <<'UNIT'
[Unit]
Description=Raydeck managed Agent
After=network-online.target raydeck-xray.service
Wants=network-online.target raydeck-xray.service
[Service]
NoNewPrivileges=yes
ProtectHome=yes
PrivateTmp=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
WorkingDirectory=/opt/raydeck-agent
Environment=RAYDECK_CONFIG_DIR=/opt/raydeck-agent/core
Environment=RAYDECK_XRAY_BIN=/opt/raydeck-agent/xray
Environment=RAYDECK_RELOAD=/opt/raydeck-agent/reload
UNIT
if [ "${RAYDECK_GEO_DISABLE:-}" = "1" ]; then
 printf 'Environment=RAYDECK_GEO_DISABLE=1\n'
fi
if [ "${RAYDECK_UFW_DISABLE:-}" = "1" ]; then
 printf 'Environment=RAYDECK_UFW_DISABLE=1\n'
fi
cat <<'UNIT'
ExecStart=/opt/raydeck-agent/raydeck-agent -managed-xray local/managed.json -config-publisher /opt/raydeck-agent/publish
Restart=on-failure
RestartSec=5
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
} >agent.service
mv -T "$tmp" "$base"
trap - EXIT
cd "$base"
install -m644 xray.service "$units/raydeck-xray.service"
install -m644 agent.service "$units/raydeck-agent.service"
systemctl daemon-reload
systemctl enable --now raydeck-xray.service
./ready || fail 'Xray 接口未就绪，请检查 journalctl -u raydeck-xray'
systemctl enable --now raydeck-agent.service
for i in $(seq 1 30); do
 if [ -f local/connected ] && systemctl is-active --quiet raydeck-agent.service; then
  echo '主控已确认托管。Xray 统计和用户管理接口已就绪。'
  exit 0
 fi
 sleep 1
done
fail '服务已安装，主控尚未确认。Agent 会自动重连，请检查 journalctl -u raydeck-agent'
