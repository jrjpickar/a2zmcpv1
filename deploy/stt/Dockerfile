FROM python:3.12-slim
WORKDIR /app
ENV HOME=/tmp HF_HUB_OFFLINE=1 PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements.txt .
RUN pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY app.py engine.py benchmark.py test_service.py run-benchmark.sh ./
# The model comes from the mounted /models folder (see README.md). Nothing is downloaded at build or run time.
USER nobody
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8890/health', timeout=4)"
CMD ["python", "app.py"]
