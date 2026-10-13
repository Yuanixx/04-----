FROM python:3.11-slim

# CPU-only 线上服务镜像。模型目录以只读卷注入，缺失/损坏工件由 /health 报 not_ready；
# 非 root 用户运行，单 worker 保证加载一次并避免多个进程争抢内存。
WORKDIR /app

ENV MODEL_DIR=/models \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

COPY serving/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt \
    && addgroup --system recsys \
    && adduser --system --ingroup recsys recsys

COPY --chown=recsys:recsys serving/app.py ./app.py

USER recsys

EXPOSE 8000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=6 \
    CMD ["python", "-c", "import json, sys, urllib.request; data=json.load(urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2)); healthy=data['status'] == 'healthy' and data['coarse_model_loaded'] and data['fine_model_loaded']; sys.exit(0 if healthy else 1)"]

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
