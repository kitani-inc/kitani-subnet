# One image, two commands: kitani-registry (runs next to the gateway) and kitani-validator (run by validators).
FROM python:3.12-slim-bookworm
RUN useradd --create-home --uid 10002 kitani
WORKDIR /app
COPY pyproject.toml ./
COPY kitani_validator ./kitani_validator
RUN pip install --no-cache-dir .
USER kitani
ENTRYPOINT []
CMD ["kitani-validator","--help"]
