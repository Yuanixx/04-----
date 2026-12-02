# 可审阅产物

`artifacts/` 只保存需要被人复核、并且能追溯到一次验证的结果，不保存源码、依赖缓存或运行日志。

## 当前内容

本目录在初始化时为空。后续只接收两类产物：

- `reports/<scope>/`：按日期和 run id 固化的验收报告，必须带 commit、目标镜像和数据库版本；
- 发布证据：离线指标、Serving 契约与审批记录，由 CI 上传后回填链接。

## 不要放这里

- Next.js `.next*`、Playwright `tests/results/` 和 `tests/reports/`：临时生成物，保持 ignored。
- 截图：界面截图含第三方图库素材与真人照片，只作为 CI run artifact 上传，不反写仓库。
- `*.log`：本机日志放 `.local/logs/`，不提交。
- 原始数据集、模型 bundle、依赖目录和密钥：分别放外部数据目录、模型目录、包管理器缓存和环境变量中。

新增报告时，目录名使用 `reports/<scope>/`，文件名包含日期、commit 或明确的 run 名称。禁止用 `current`、`final` 覆盖旧报告；CI 运行产物只上传到对应 run，不反写仓库快照。
