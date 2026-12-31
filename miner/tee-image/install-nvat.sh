#!/bin/bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
for name in libnvat nvattest; do
  python3 -c 'import sys,urllib.request; urllib.request.urlretrieve("https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2204/x86_64/"+sys.argv[1]+"_2.1.0.1795211591-1_amd64.deb", sys.argv[1]+".deb")' "$name"
done
sha256sum -c <<'SUMS'
610b0919e8192fc8e02da56dfa617403a83051807b868d8444f4adfd8a9de409  libnvat.deb
91d8ecd105e2c29535f20a66404cacc7b7acf0f43c3b1de8b17852f9c2783d7b  nvattest.deb
SUMS
dpkg -i libnvat.deb nvattest.deb
nvattest version
