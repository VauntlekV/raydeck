#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export PATH="$PATH:$HOME/.cargo/bin"
case "$1" in
  amd64|x86_64) cpu=x86_64; machine=x86-64 ;;
  arm64|aarch64) cpu=aarch64; machine='ARM aarch64' ;;
  *) echo "Unsupported Agent architecture: $1" >&2; exit 1 ;;
esac
target=$cpu-unknown-linux-musl
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-agent/target}
key=$(printf '%s' "$target" | tr - _)
if [ "$cpu" = "$(uname -m)" ] && command -v musl-gcc >/dev/null; then
  export "CC_$key=musl-gcc"
elif command -v zig >/dev/null; then
  # Zig compiles ring and SQLite. Rust supplies musl and the final linker.
  export "CC_$key=zig cc" "CFLAGS_$key=-target $cpu-linux-musl" "AR_$key=ar"
  export "CARGO_TARGET_$(printf '%s' "$key" | tr 'a-z' 'A-Z')_LINKER=rust-lld"
else
  echo "Install native musl-gcc or Zig to build $target" >&2
  exit 1
fi
cargo build --release --locked --manifest-path agent/Cargo.toml --target "$target"
bin=$CARGO_TARGET_DIR/$target/release/raydeck-agent
file -b "$bin" | grep -Eq ", $machine, .* (static-pie|statically) linked,(.*,)? stripped$" || {
  file "$bin" >&2
  exit 1
}
printf '%s\n' "$bin"
