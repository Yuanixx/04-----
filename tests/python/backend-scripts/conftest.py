"""后端数据脚本测试的统一引导（conftest）。

被测对象：backend/scripts 下的数据导入与校验脚本（import_common、
verify_import 等）。它们是仓库内平铺脚本而非安装包，只能靠路径导入。

体系位置：backend-scripts 层自动化测试的共享入口；pytest 收集该目录
用例前自动加载本文件，为全部用例提供一致的模块解析环境。

依赖与 mock 边界：本文件只调整 ``sys.path``，不建立 PG/Redis 连接、
不读取数据集；真实连接工厂由各用例自行 monkeypatch 替换。

关键设计决策：用 ``Path(__file__)`` 向上反推仓库根（parents[3]），
使 pytest 从任意工作目录启动都能定位脚本；插入 path[0] 保证优先于
可能同名的第三方模块。

运行方式：``pytest tests/python/backend-scripts``，无需外部服务。
"""

from __future__ import annotations

import sys
from pathlib import Path

# 本文件位于 tests/python/backend-scripts/，parents[3] 即仓库根；
# 不基于 CWD 推导，避免从不同目录启动 pytest 时路径漂移。
SCRIPT_DIR = Path(__file__).resolve().parents[3] / "backend" / "scripts"
# 幂等注入并置于最前：确保脚本模块解析到仓库源码而非同名缓存/三方包。
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))
