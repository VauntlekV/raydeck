#!/bin/sh
set -eu
umask 077
dir=${1:-local/pki}
if [ -f "$dir/ready" ]; then exit 0; fi
mkdir -p "$(dirname "$dir")"
mkdir "$dir"
cd "$dir"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 -subj /CN=Raydeck-Local -addext basicConstraints=critical,CA:TRUE -keyout ca.key -out ca.crt
issue(){
 openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$1.key" -subj "/CN=$2" -out "$1.csr"
 printf '%s\n' "extendedKeyUsage=$3" "subjectAltName=$4" > "$1.ext"
 openssl x509 -req -in "$1.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 -extfile "$1.ext" -out "$1.crt"
}
issue controller localhost serverAuth IP:127.0.0.1
issue agent demo-01 clientAuth DNS:demo-01
touch ready
