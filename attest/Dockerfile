FROM python:3.12-slim-bookworm
RUN useradd --create-home --uid 10001 attest
WORKDIR /app
COPY pyproject.toml ./
COPY kitani_attest ./kitani_attest
RUN pip install --no-cache-dir . && pip check
USER attest
EXPOSE 8091
HEALTHCHECK --interval=15s --timeout=5s CMD python -c "import urllib.request,sys;sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8091/health').status==200 else 1)"
CMD ["uvicorn","kitani_attest.app:from_env","--factory","--host","0.0.0.0","--port","8091","--no-access-log"]
