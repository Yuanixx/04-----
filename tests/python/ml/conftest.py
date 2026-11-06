"""ML 层测试的统一引导（conftest）：把 ``ml`` 源码根加入导入路径。

被测对象：ml/scripts 包（baseline_data、dataset_import 等训练与数据
管道模块）。它们按仓库源码树组织、未打包安装，必须靠路径导入。

体系位置：ML 合同测试层（tests/python/ml）的共享入口，pytest 自动
加载；与 backend-scripts 的 conftest 平行，各自服务不同被测层。

依赖与 mock 边界：本文件只改 ``sys.path``，不启动数据库/模型服务、
不下载数据；需要真实模型工件的用例通过环境变量 opt-in，工件缺失时
skip 而不是生成伪工件，保证"绿了就是真验证过"。

关键设计决策：用 ``Path(__file__)`` 反推仓库根（parents[3]），无论
从仓库根还是子目录运行 pytest 都能稳定导入 ml 源码。

运行方式：``pytest tests/python/ml``；重数据用例需预先设置对应环境变量。
"""

from __future__ import annotations

import sys
from pathlib import Path

# 本文件位于 tests/python/ml/，parents[3] 即仓库根，再进入 ml 源码目录；
# 显式基于 __file__ 而非 CWD，防止从不同目录启动时导入失败。
ML_ROOT = Path(__file__).resolve().parents[3] / "ml"
# 幂等注入并置于最前：确保 ml/scripts 解析到仓库源码而非同名已安装包。
if str(ML_ROOT) not in sys.path:
    sys.path.insert(0, str(ML_ROOT))
