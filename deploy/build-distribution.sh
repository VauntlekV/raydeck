#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

repo="${RAYDECK_GITHUB_REPO:-VauntlekV/raydeck}"
tag="${RAYDECK_RELEASE_TAG:-latest}"
out="${RAYDECK_DIST_DIR:-local/release}"

mkdir -p "$(dirname "$out")"
stage=$(mktemp -d "$(dirname "$out")/release-XXXXXXXX")
cleanup() {
  if command -v trash-put >/dev/null 2>&1; then
    trash-put -- "$1"
  else
    python3 - "$1" <<'PY'
import pathlib, shutil, sys

path = pathlib.Path(sys.argv[1])
if not path.name or path.name == "..":
    sys.exit("Unsafe cleanup path")
if path.is_symlink() or not path.is_dir():
    path.unlink(missing_ok=True)
else:
    shutil.rmtree(path)
PY
  fi
}
trap 'cleanup "$stage"' EXIT

digest() { sha256sum "$1" | cut -d' ' -f1; }

export RAYDECK_GITHUB_REPO="$repo"
if [ "$tag" != latest ] || [ -n "${RAYDECK_REVISION:-}" ]; then
  export RAYDECK_AGENT_VERSION="${RAYDECK_REVISION:-$tag}"
fi
for arch in amd64 arm64; do
  agent=$(sh deploy/build-agent.sh "$arch")
  gzip -cn "$agent" >"$stage/agent-$arch.gz"
done

sed \
  -e "/^@PUBLISH@$/r deploy/publish-xray.sh" \
  -e "/^@PUBLISH@$/d" \
  -e "s|@REPO@|$repo|g" \
  -e "s|@TAG@|$tag|g" \
  -e "s/@AMD64@/$(digest "$stage/agent-amd64.gz")/" \
  -e "s/@ARM64@/$(digest "$stage/agent-arm64.gz")/" \
  deploy/install-agent.sh >"$stage/install.sh"
sed -e "s|@REPO@|$repo|g" -e "s|@TAG@|$tag|g" deploy/install-controller.sh >"$stage/install-controller.sh"
chmod 755 "$stage/install.sh" "$stage/install-controller.sh"
cp deploy/update.py deploy/raydeck.service deploy/raydeck-update.socket deploy/raydeck-update@.service "$stage/"

installer_sha=$(digest "$stage/install.sh")
if [ "${RAYDECK_WRITE_FRONTEND:-0}" = 1 ]; then
  cat >frontend/src/distribution.ts <<EOF
export const releaseRepo = "$repo";
export const releaseTag = "$tag";
export const installerSHA256 = "$installer_sha";
EOF
fi

if [ "${RAYDECK_BUILD_RELEASE:-0}" = 1 ]; then
  if [ "${RAYDECK_SKIP_NPM_CI:-0}" = 1 ] && [ -d frontend/node_modules ]; then
    (cd frontend && npm run build)
  else
    (cd frontend && npm ci --no-audit --no-fund && npm run build)
  fi
  rev="${RAYDECK_REVISION:-$tag}"
  commit="${RAYDECK_COMMIT:-$(git rev-parse HEAD 2>/dev/null || echo unknown)}"
  published_at="${RAYDECK_PUBLISHED_AT:-$(date +%s)}"
  for arch in amd64 arm64; do
    GOOS=linux GOARCH=$arch CGO_ENABLED=0 go build -trimpath -buildvcs=false \
      -ldflags="-s -w -X main.revision=$rev" -o "$stage/raydeck-controller" ./cmd/controller
    gzip -cn "$stage/raydeck-controller" >"$stage/raydeck-controller-linux-$arch.gz"
    rm -f "$stage/raydeck-controller"

    GOOS=linux GOARCH=$arch CGO_ENABLED=0 go build -trimpath -buildvcs=false \
      -ldflags="-s -w" -o "$stage/raydeck-ops" ./cmd/raydeck-ops
    gzip -cn "$stage/raydeck-ops" >"$stage/raydeck-ops-linux-$arch.gz"
    rm -f "$stage/raydeck-ops"
  done

  amd64_sha=$(digest "$stage/raydeck-controller-linux-amd64.gz")
  arm64_sha=$(digest "$stage/raydeck-controller-linux-arm64.gz")
  cat >"$stage/release.json" <<EOF
{
  "version": "$rev",
  "commit": "$commit",
  "publishedAt": $published_at,
  "assets": {
    "linux-amd64": {
      "file": "raydeck-controller-linux-amd64.gz",
      "sha256": "$amd64_sha"
    },
    "linux-arm64": {
      "file": "raydeck-controller-linux-arm64.gz",
      "sha256": "$arm64_sha"
    }
  }
}
EOF
  (
    cd "$stage"
    sha256sum \
      agent-amd64.gz \
      agent-arm64.gz \
      raydeck-controller-linux-amd64.gz \
      raydeck-controller-linux-arm64.gz \
      raydeck-ops-linux-amd64.gz \
      raydeck-ops-linux-arm64.gz \
      install.sh install-controller.sh release.json \
      update.py raydeck.service raydeck-update.socket raydeck-update@.service >SHA256SUMS
  )
fi

if [ -e "$out" ] || [ -L "$out" ]; then
  cleanup "$out"
fi
mv "$stage" "$out"
trap - EXIT
echo "已生成分发产物: $out (install.sh SHA-256: $installer_sha)"
