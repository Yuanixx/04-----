"""跨语言空间身份契约：TS 在线空间目录与 Python 离线产出脚本必须逐字一致。

为什么单独锁这一条：`note_embedding` 的主键是 (note_id, model_name)，在线按
model_name + model_version 精确查询。任何一侧改名或升版本而另一侧没跟上，
表现都是「召回静默变成 0 条」——不报错、不掉健康检查，只在效果上退化。
这种漂移只能靠契约测试拦住。

实现上不导入 `build_semantic_index`（它依赖 sklearn/torch 之外的整套文本栈），
而是用 `ast` 读取源码里的常量，避免为了一个字符串比较把重依赖拖进最小测试环境。
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

from scripts.baseline_data import EMBEDDING_DIM
from scripts.export_recall_index import RECALL_MODEL_NAME, RECALL_MODEL_VERSION

REPO_ROOT = Path(__file__).resolve().parents[3]
SPACE_FILE = (
    REPO_ROOT / "backend/ts-app/src/recommend/retrieval/retrieval-space.ts"
)
SERVICE_FILE = (
    REPO_ROOT / "backend/ts-app/src/recommend/retrieval/retrieval-spaces.service.ts"
)
SEMANTIC_SCRIPT = REPO_ROOT / "ml/scripts/build_semantic_index.py"


def _ts_space(name: str) -> dict[str, str]:
    """从 TS 空间目录里抽取指定常量的字段（对象字面量的浅层解析）。"""
    source = SPACE_FILE.read_text(encoding="utf-8")
    block = re.search(
        r"export const " + name + r": RetrievalSpace = \{(.*?)\n\};",
        source,
        re.S,
    )
    assert block is not None, f"{SPACE_FILE} 里找不到空间常量 {name}"
    body = block.group(1)
    fields: dict[str, str] = {}
    for key in ("id", "modelName", "modelVersion"):
        matched = re.search(rf'{key}: "([^"]+)"', body)
        assert matched is not None, f"{name} 缺少字段 {key}"
        fields[key] = matched.group(1)
    dim = re.search(r"dim: ([^,\n]+)", body)
    assert dim is not None, f"{name} 缺少 dim"
    fields["dim"] = dim.group(1).strip()
    return fields


def _python_constant(path: Path, name: str) -> str:
    """用 ast 读取 Python 模块里的字符串常量，不执行模块（避免引入重依赖）。"""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    for node in tree.body:
        if not isinstance(node, ast.Assign):
            continue
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id == name:
                value = node.value
                assert isinstance(value, ast.Constant), f"{name} 必须是字符串常量"
                return str(value.value)
    raise AssertionError(f"{path} 里找不到常量 {name}")


class TestTwoTowerSpaceIdentity:
    """双塔空间：TS 在线目录与导出脚本必须同源。"""

    def test_model_identity_matches_export_script(self):
        space = _ts_space("TWO_TOWER_SPACE")
        assert space["modelName"] == RECALL_MODEL_NAME
        assert space["modelVersion"] == RECALL_MODEL_VERSION

    def test_dimension_matches_pgvector_contract(self):
        space = _ts_space("TWO_TOWER_SPACE")
        assert space["dim"] == "EMBEDDING_DIM"
        assert EMBEDDING_DIM == 128


class TestSemanticSpaceIdentity:
    """语义空间：TS 在线目录与 n-gram 建库脚本必须同源。"""

    def test_model_identity_matches_semantic_script(self):
        space = _ts_space("SEMANTIC_SPACE")
        assert space["modelName"] == _python_constant(
            SEMANTIC_SCRIPT, "SEMANTIC_MODEL_NAME"
        )
        assert space["modelVersion"] == _python_constant(
            SEMANTIC_SCRIPT, "SEMANTIC_MODEL_VERSION"
        )

    def test_dimension_is_shared(self):
        assert _ts_space("SEMANTIC_SPACE")["dim"] == "EMBEDDING_DIM"


class TestSpaceCatalog:
    """空间目录与运行时开关：id 集合稳定，默认回退目标存在。"""

    def test_space_ids_are_stable(self):
        assert _ts_space("TWO_TOWER_SPACE")["id"] == "two_tower"
        assert _ts_space("SEMANTIC_SPACE")["id"] == "semantic"

    def test_runtime_key_matches_documentation(self):
        source = SERVICE_FILE.read_text(encoding="utf-8")
        assert 'VECTOR_SPACE_CONFIG_KEY = "vectorSpaceId"' in source
        # 默认回退必须是双塔空间：语义空间在空库里可能没有数据。
        assert "TWO_TOWER_SPACE.id" in source
