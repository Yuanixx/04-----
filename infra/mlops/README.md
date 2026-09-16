# Local MLOps stack

This stack is isolated from the application database and from
`infra/docker/docker-compose.yml`. It runs MLflow 3.14 with its own PostgreSQL
metadata database and MinIO buckets for MLflow artifacts and DVC objects.

## Start

```powershell
Set-Location infra/mlops
Copy-Item .env.example .env
docker compose up -d --build
docker compose ps
```

Endpoints:

- MLflow: `http://localhost:5000`
- MinIO S3 API: `http://localhost:19000`
- MinIO console: `http://localhost:19001`
- isolated PostgreSQL: `localhost:55432`

## Train and track

```powershell
$env:MLFLOW_TRACKING_URI = "http://localhost:5000"
$env:MLFLOW_REGISTRY_URI = $env:MLFLOW_TRACKING_URI
$env:MLFLOW_EXPERIMENT = "recsys-recommendation"
$env:MLFLOW_REQUIRED = "true"
$env:RECSYS_DATA_ROOT = "datasets"
$env:PYTHONPATH = "ml"

python ml/scripts/train_xgboost.py `
  --manifest ml/manifests/movielens-latest-small.json `
  --output-dir ml/models/xgb `
  --version movielens-v1 `
  --num-boost-round 50
```

Real-data runs are registered as `candidate` with `promotion_eligible=false`.
Record immutable offline-metric evidence, serving-contract evidence, and the
approver before assigning `champion`:

```powershell
python -c "from scripts.mlflow_tracker import mark_model_promotion_eligible; mark_model_promotion_eligible('recsys-xgb-coarse', 'VERSION', offline_metrics_evidence='report:offline-id', serving_contract_evidence='report:serving-id', approved_by='reviewer@example.invalid')"
python -c "from scripts.mlflow_tracker import promote_candidate_to_champion; print(promote_candidate_to_champion('recsys-xgb-coarse'))"
```

Smoke artifacts remain visible in experiment tracking but are never registered and
cannot receive `candidate` or `champion`.

## DVC remote

The tracked `.dvc/config` points at the `recsys-dvc` bucket. Keep credentials in the
environment (or `.dvc/config.local`, which must never be committed):

```powershell
$env:AWS_ACCESS_KEY_ID = "minioadmin"
$env:AWS_SECRET_ACCESS_KEY = "minioadmin-local-only"
dvc remote list
dvc push
```

## Stop

```powershell
docker compose down
```

Use `docker compose down -v` only when intentionally deleting all local MLflow and
DVC state.
