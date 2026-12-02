FROM python:3.12-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app

RUN groupadd --system appuser \
    && useradd --system --gid appuser --create-home appuser \
    && install -d -o appuser -g appuser /app/data

ENV DATA_DIR=/app/data
ENV MAX_WORKERS=2

USER appuser
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["python", "-c", "from http.client import HTTPConnection; conn = HTTPConnection('127.0.0.1', 8000, timeout=3); conn.request('GET', '/api/health/live'); raise SystemExit(conn.getresponse().status != 200)"]

# Keep one process for SQLite WAL, the in-process task queue and rate limits.
# Pass the original socket peer to the app's TRUSTED_PROXIES check.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--no-proxy-headers"]
