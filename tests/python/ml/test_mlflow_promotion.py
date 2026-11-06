"""MLflow candidate/champion 晋级门禁测试，使用内存 registry 替身。"""

from types import SimpleNamespace

import pytest

from scripts import mlflow_tracker


class FakeRegistryClient:
    """用内存字典模拟 MLflow registry 的版本、标签和 alias 行为。

    替身只验证本项目晋级状态机，不连接真实 MLflow，也不覆盖并发写入或服务端权限。
    """

    def __init__(self):
        """初始化空版本表与 alias 表，测试间由 fixture 重新创建。"""
        self.versions = {}
        self.aliases = {}

    def add_version(self, name, version, tags):
        """登记一个带初始标签的模型版本，供后续晋级调用查询。"""
        self.versions[(name, str(version))] = SimpleNamespace(
            version=str(version),
            tags=dict(tags),
        )

    def get_model_version(self, name, version):
        """返回精确版本；不存在时让 KeyError 暴露 fixture 配置错误。"""
        return self.versions[(name, str(version))]

    def set_model_version_tag(self, name, version, key, value):
        """模拟 MLflow 的版本标签写入，保留字符串值以匹配远端 API。"""
        self.get_model_version(name, version).tags[key] = value

    def set_registered_model_alias(self, name, alias, version):
        """把 alias 指向版本号；不做权限或版本存在性校验以保持替身最小化。"""
        self.aliases[(name, alias)] = str(version)

    def get_model_version_by_alias(self, name, alias):
        """沿 alias 反查版本对象，模拟晋级后读取 champion/candidate 的路径。"""
        version = self.aliases[(name, alias)]
        return self.get_model_version(name, version)


@pytest.fixture
def fake_registry(monkeypatch):
    """注入内存 registry client，并重置 tracker 的 MLflow 初始化失败状态。"""
    client = FakeRegistryClient()
    fake_mlflow = SimpleNamespace(
        tracking=SimpleNamespace(MlflowClient=lambda: client),
    )
    monkeypatch.setattr(mlflow_tracker, "_mlflow", fake_mlflow)
    monkeypatch.setattr(mlflow_tracker, "_initialization_failed", False)
    return client


def test_new_real_model_is_candidate_but_not_automatically_eligible(fake_registry):
    """测试点：新登记的真实模型只能成为 candidate，未过门禁不得晋级 champion。

    预置：内存 registry 登记版本 2；步骤：执行 _tag_and_alias_candidate 后
    检查标签并尝试直接设 champion alias；预期：synthetic_smoke_only=false、
    promotion_eligible=false、candidate alias 已指向版本 2，且 champion 设置
    抛出 "not promotion_eligible"。
    """
    fake_registry.add_version("model", "2", {})

    mlflow_tracker._tag_and_alias_candidate(
        model_name="model",
        version="2",
        run_id="run-2",
        metadata={"artifact_schema_version": "1.0"},
    )

    version = fake_registry.get_model_version("model", "2")
    assert version.tags["synthetic_smoke_only"] == "false"
    assert version.tags["promotion_eligible"] == "false"
    assert fake_registry.aliases[("model", "candidate")] == "2"
    with pytest.raises(ValueError, match="not promotion_eligible"):
        mlflow_tracker.set_model_alias("model", "2", "champion")


def test_champion_requires_and_records_all_promotion_evidence(fake_registry):
    """测试点：champion 晋级必须先补齐三类证据标签，缺一即拒绝。

    预置：已标记不可晋级的版本 2；步骤：先以空离线证据调用 mark（应拒绝），
    再补齐全部证据后晋级并设置 alias；预期：拒绝时抛 "promotion evidence is
    required"，通过后 promotion_eligible=true 且三个证据标签与 reviewer 落盘，
    champion alias 成功指向该版本。
    """
    fake_registry.add_version(
        "model",
        "2",
        {"synthetic_smoke_only": "false", "promotion_eligible": "false"},
    )
    with pytest.raises(ValueError, match="promotion evidence is required"):
        mlflow_tracker.mark_model_promotion_eligible(
            "model",
            "2",
            offline_metrics_evidence="",
            serving_contract_evidence="report:serving-2",
            approved_by="reviewer@example.invalid",
        )

    mlflow_tracker.mark_model_promotion_eligible(
        "model",
        "2",
        offline_metrics_evidence="report:offline-2",
        serving_contract_evidence="report:serving-2",
        approved_by="reviewer@example.invalid",
    )
    mlflow_tracker.set_model_alias("model", "2", "champion")

    tags = fake_registry.get_model_version("model", "2").tags
    assert tags["promotion_eligible"] == "true"
    assert tags["offline_metrics_evidence"] == "report:offline-2"
    assert tags["serving_contract_evidence"] == "report:serving-2"
    assert tags["promotion_approved_by"] == "reviewer@example.invalid"
    assert fake_registry.aliases[("model", "champion")] == "2"
