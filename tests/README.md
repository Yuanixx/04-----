# 测试目录

所有自动测试和发布验收脚本统一放在本目录，生产源码目录不再混放测试文件。

| 目录 | 范围 |
|---|---|
| `java/` | Maven 各模块的 JUnit/Mockito 测试 |
| `web/e2e/` | Next.js Web 的 Playwright 浏览器测试 |
| `admin/` | React Admin 的 Vitest 契约测试 |
| `python/ml/` | 训练、特征、制品和 MLflow 的 pytest 测试 |
| `python/backend-scripts/` | 后端数据脚本的 pytest 测试 |
| `acceptance/api/` | Java API 黑盒验收 |
| `acceptance/ml-serving/` | ML Serving HTTP 契约验收 |
| `infra/database/` | 数据库 schema、索引和幂等性验收 |

## 命名规则

- 一级目录按运行时或验收层命名，使用小写英文：`java`、`python`、`web`、`admin`、`acceptance`、`infra`。
- 二级目录按工程或对象命名，使用 kebab-case，并与 Maven `artifactId` 或系统名称一致。
- Java 使用 `*Test.java`，Python 使用 `test_*.py`，Vitest 使用 `*.test.ts`，Playwright 使用 `*.spec.ts`。
- 回归用例保留 `.regression.spec.ts` 后缀；共享辅助代码使用普通源码名，例如 `helpers.ts`、`conftest.py`。
- `reports/` 和 `results/` 仅存生成物并由 Git 忽略，不得放测试源码。

## 唯一入口

生产目录中的 `src/test`、`ml/tests`、`backend/scripts/tests` 和 `frontend/apps/web/e2e` 均为退役路径。构建配置可以从原工程目录启动，但测试源码必须从本目录收集；新增测试不得写回生产源码树。

测试命名遵循所用框架：Java 使用 `*Test.java`，Python 使用 `test_*.py`，浏览器测试使用 `*.spec.ts`，TypeScript 单元测试使用 `*.test.ts`。

各套件仍从对应工程目录运行，准确命令见 `docs/01-项目手册/03-验收矩阵.md`。
