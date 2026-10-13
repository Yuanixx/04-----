# 数据集清单

受版本控制的 manifest 描述数据来源和预期文件；原始数据保留在 Git 之外。
在 Windows 上导入前先设置数据根目录：

```powershell
$env:RECSYS_DATA_ROOT = "datasets"
$env:PYTHONPATH = "ml"
python -c "from scripts.dataset_import import import_dataset; import_dataset('ml/manifests/movielens-latest-small.json', 'ml/normalized/movielens_small')"
```

仓库内的 MovieLens manifest 是真实数据集成基线，不代表获得再分发或商业使用数据集的许可。
凭据和受许可约束的原始文件必须保留在此目录之外。
