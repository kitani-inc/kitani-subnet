#!/bin/sh
# Verify the exact scanner binary before execution. No container gets the Docker socket.
set -eu
[ "$#" -gt 0 ] || exit 2
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
wget -q -O "$temp/trivy.tar.gz" https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy_0.77.0_Linux-64bit.tar.gz
echo "c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6  $temp/trivy.tar.gz" | sha256sum -c -
tar xzf "$temp/trivy.tar.gz" -C "$temp" trivy
for image in "$@"; do
    "$temp/trivy" image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --no-progress --parallel 1 "$image"
done
