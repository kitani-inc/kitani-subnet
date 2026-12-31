# Open-tier miner. Private-tier miners run inside the attested confidential-VM image (see miner/tee-image/).
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
RUN apt-get update && apt-get install -y --no-install-recommends libstdc++6 && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:610b0919e8192fc8e02da56dfa617403a83051807b868d8444f4adfd8a9de409 https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2204/x86_64/libnvat_2.1.0.1795211591-1_amd64.deb /tmp/libnvat.deb
ADD --checksum=sha256:91d8ecd105e2c29535f20a66404cacc7b7acf0f43c3b1de8b17852f9c2783d7b https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2204/x86_64/nvattest_2.1.0.1795211591-1_amd64.deb /tmp/nvattest.deb
RUN dpkg -i /tmp/libnvat.deb /tmp/nvattest.deb && rm /tmp/*.deb && nvattest version
RUN useradd --create-home --uid 10003 miner
WORKDIR /app
COPY build.lock requirements.lock ./
RUN python -m pip install --no-cache-dir --only-binary=:all: --require-hashes -r build.lock \
 && python -m pip install --no-cache-dir --only-binary=:all: --require-hashes -r requirements.lock
COPY pyproject.toml ./
COPY kitani_miner ./kitani_miner
RUN python -m pip install --no-cache-dir --no-deps --no-build-isolation '.[gpu-work]' && python -m pip check
# pip vendors build tooling that isn't needed in a sealed runtime.
RUN python -m pip uninstall -y pip
USER miner
ENTRYPOINT ["kitani-miner"]
