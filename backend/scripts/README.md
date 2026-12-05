# RecSys 数据集导入脚本

所有数据集默认下载到仓库根 `datasets/`（可用 `DATASETS_DIR` 覆盖），不要放 C 盘。

## 依赖安装

```bash
cd backend/scripts
pip install -r requirements.txt
```

只运行不连接外部服务的脚本单元测试时，安装精简依赖并从仓库根目录执行：

```bash
pip install -r backend/scripts/requirements-test.txt
pytest tests/python/backend-scripts -q
```

## 基础设施入口

本目录只放数据导入和运行维护脚本，不生成第二套 Docker Compose，也不直接执行兼容用
`schema.sql`。本地服务统一按[首次启动说明](../../docs/01-%E9%A1%B9%E7%9B%AE%E6%89%8B%E5%86%8C/01-%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B.md)使用
`infra/docker/docker-compose.yml`；数据库版本只由 Flyway migration 管理。

## 使用方法

### Phase 1: 冒烟测试（10分钟）

1. 下载 KuaiRec small_matrix：
```powershell
New-Item -ItemType Directory -Force -Path datasets
cd datasets
Invoke-WebRequest -Uri "https://zenodo.org/records/18164998/files/KuaiRec.zip" -OutFile "KuaiRec.zip"
Expand-Archive -Path "KuaiRec.zip" -DestinationPath "KuaiRec"
```

2. 确保PG/Redis已启动：
```bash
# 按 infra/docker 的 docker compose 启动或本地启动
```

3. 运行导入：
```bash
cd backend/scripts
python import_kuairec.py small_matrix
```

4. 验证：
```sql
-- PG
SELECT count(*) FROM cc_user;   -- ~1.5K+
SELECT count(*) FROM note;      -- ~3.3K+
SELECT count(*) FROM user_like; -- 数十万+
```
```bash
# Redis
redis-cli ZCARD rec:hot:last_24h  # ~3.3K+
```

### Phase 2: 本地开发

```bash
# 导入KuaiRec全量
python import_kuairec.py big_matrix

# 导入KuaiRand-Pure（多目标精排）
python import_kuairand.py

# KuaiSAR/Qilin 的 backend 导入器会拒绝尚未验证的官方嵌套布局，
# 防止“返回成功但实际 0 行”。规范化请使用 ml/scripts/dataset_import.py。

# 生成embedding写Redis
python build_embeddings.py
```

### 环境变量

- `PG_DSN`: PostgreSQL连接串，默认 `postgresql://recsys:recsys123@localhost:5432/recsys`
- `REDIS_URL`: Redis连接串，默认 `redis://localhost:6379/0`
- `DATASETS_DIR`: 数据集根目录，默认仓库根 `datasets/`

## 脚本说明

| 脚本 | 用途 | 数据集 |
|------|------|--------|
| `import_common.py` | 公共工具库 | - |
| `import_kuairec.py` | KuaiRec导入 | 快手全观测推荐数据集 |
| `import_kuairand.py` | KuaiRand-Pure导入 | 快手无偏序列+12种反馈 |
| `import_kuaisar.py` | 防误导入口：拒绝未验证官方布局 | KuaiSAR |
| `import_qilin.py` | 防误导入口：拒绝官方嵌套布局写库 | Qilin |
| `build_embeddings.py` | 旧版 TF-IDF Redis 用户向量诊断，不写 pgvector | 本地诊断 |
| `reindex_es.py` | ES 索引重建；`--recreate` 会删除并重建索引 | 同步 PG note 到 Elasticsearch |
| `reconcile_es.py` | ES 索引对账：报告 missing/stale/orphan，`--apply` 修复、`--prune` 删孤儿；默认 dry-run | 索引与 PG 最终一致性巡检 |
| `cleanup_media_orphans.py` | 本地媒体双向孤儿：磁盘无引用文件（超宽限期才删）与库内失效引用；默认只报告 | 媒体存储运维 |
| `verify_data_health.py` | 只读检查 PostgreSQL、Redis 与最低数据可用性 | 本地健康检查 |
| `../../tests/acceptance/api/verify_api_acceptance.py` | Java API 角色、状态、并发和存储黑盒验收 | 集成验收 |
| `../../tests/python/backend-scripts/` | 不连接外部服务的 pytest 单元测试 | CI / 本地回归 |

## ID偏移量约定（避免数据集间ID冲突）

| 数据集 | USER_OFFSET | NOTE_OFFSET |
|--------|------------|-------------|
| KuaiRec | 10000 | 20000 |
| KuaiSAR | 30000 | 40000 |
| TikTok MMSSL | 50000 | 60000 |
| MicroLens | 70000 | 80000 |
| Qilin | 90000 | 100000 |
| KuaiRand | 120000 | 130000 |
| Tenrec | 150000 | 160000 |
