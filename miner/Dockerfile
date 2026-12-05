# Open-tier miner. Private-tier miners run inside the attested confidential-VM image (see miner/tee-image/).
FROM python:3.12-slim-bookworm
RUN useradd --create-home --uid 10003 miner
WORKDIR /app
COPY pyproject.toml ./
COPY kitani_miner ./kitani_miner
RUN pip install --no-cache-dir '.[gpu-work]'
USER miner
ENTRYPOINT ["kitani-miner"]
