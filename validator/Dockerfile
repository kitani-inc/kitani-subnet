# One image, two commands: kitani-registry (runs next to the gateway) and kitani-validator (run by validators).
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --uid 10002 kitani
WORKDIR /app
COPY build.lock requirements.lock ./
RUN python -m pip install --no-cache-dir --only-binary=:all: --require-hashes -r build.lock \
 && python -m pip install --no-cache-dir --only-binary=:all: --require-hashes -r requirements.lock
COPY pyproject.toml ./
COPY kitani_validator ./kitani_validator
RUN python -m pip install --no-cache-dir --no-deps --no-build-isolation . && python -m pip check
# pip vendors build tooling that isn't needed in a sealed runtime.
RUN python -m pip uninstall -y pip
USER kitani
ENTRYPOINT []
CMD ["kitani-validator","--help"]
