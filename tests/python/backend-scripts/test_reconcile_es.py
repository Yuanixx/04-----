"""ES 索引对账脚本（reconcile_es.py）的差异判定与修复动作契约测试。

对账的价值全在判定规则上：漏判会让索引长期落后，误判会让脚本反复重写甚至删掉
可见文档。因此这里逐条锁定 missing/stale/orphan 的边界，以及 apply 阶段
「非 2xx 必须抛错」「404 视为删除达成」两条安全语义，全程不连真实 PG/ES。
"""

from __future__ import annotations

import reconcile_es


def test_missing_stale_orphan_are_classified_separately():
    """测试点：三类差异互斥且各自归位。

    预置：期望 3 条、索引侧 3 条（1 条对齐、1 条状态漂移、1 条仅索引有）；
    步骤：plan_reconcile；预期：missing=索引缺失的那条、stale=状态不一致的、
    orphan=源端已不可见的，inSync 只统计真正一致的。
    """
    expected = {
        1: {"status": "APPROVED", "likeCount": 0, "commentCount": 0, "title": "a"},
        2: {"status": "APPROVED", "likeCount": 0, "commentCount": 0, "title": "b"},
        3: {"status": "APPROVED", "likeCount": 0, "commentCount": 0, "title": "c"},
    }
    indexed = {
        1: {"status": "APPROVED", "likeCount": 0, "commentCount": 0, "title": "a"},
        2: {"status": "PENDING", "likeCount": 0, "commentCount": 0, "title": "b"},
        9: {"status": "APPROVED", "likeCount": 0, "commentCount": 0, "title": "z"},
    }

    plan = reconcile_es.plan_reconcile(expected, indexed)

    assert plan.missing == [3]
    assert plan.stale == [2]
    assert plan.orphan == [9]
    assert plan.in_sync == 1
    assert plan.has_drift is True


def test_identical_snapshots_report_no_drift():
    """测试点：完全一致的快照不得报任何差异（否则定时对账会天天误告警）。

    预置：两侧同一份快照；步骤：plan_reconcile；预期：所有差异列表为空且 has_drift=False。
    """
    snapshot = {
        1: {"status": "APPROVED", "likeCount": 3, "commentCount": 1, "title": "a"},
    }

    plan = reconcile_es.plan_reconcile(snapshot, dict(snapshot))

    assert plan.to_dict() == {"missing": [], "stale": [], "orphan": [], "inSync": 1}
    assert plan.has_drift is False


def test_compare_only_declared_fields():
    """测试点：未声明的字段差异不应触发 stale。

    预置：仅 content 不同（未列入对比字段）；步骤：plan_reconcile 默认字段；
    预期：判为一致——避免每次重建索引后因无关字段反复重写。
    """
    expected = {1: {"status": "APPROVED", "likeCount": 0, "commentCount": 0, "title": "a"}}
    indexed = {
        1: {
            "status": "APPROVED",
            "likeCount": 0,
            "commentCount": 0,
            "title": "a",
            "content": "完全不同",
        }
    }

    plan = reconcile_es.plan_reconcile(expected, indexed)

    assert plan.stale == []
    assert plan.in_sync == 1


def test_normalize_value_treats_null_and_empty_as_equal():
    """测试点：null 与空串、以及不同顺序的标签数组必须视为同值。

    预置：title 一侧 None 一侧 ""、tags 顺序相反；步骤：normalize_value 比较；
    预期：两种写法归一后相等——ES 缺字段与 PG 空列是同一语义。
    """
    assert reconcile_es.normalize_value(None) == reconcile_es.normalize_value("")
    assert reconcile_es.normalize_value(["b", "a"]) == reconcile_es.normalize_value(
        ["a", "b"]
    )
    assert reconcile_es.normalize_value(0) == 0


def test_row_to_source_maps_columns_and_keeps_nulls():
    """测试点：数据库行到 _source 的映射必须保留空值语义。

    预置：作者已删（user_id=None）、无分类、`category_id=None`、无标签；
    步骤：row_to_source；预期：userId/categoryId 保持 None（不伪造 0）、tags=[]、
    计数字段先按 0 兜底。
    """
    row = {
        "id": 12,
        "title": "t",
        "content": None,
        "user_id": None,
        "author_name": None,
        "category_id": None,
        "status": "APPROVED",
        "created_at": None,
        "tags": None,
    }

    source = reconcile_es.row_to_source(row)

    assert source["userId"] is None
    assert source["categoryId"] is None
    assert source["tags"] == []
    assert source["content"] == ""
    assert source["likeCount"] == 0
    assert source["commentCount"] == 0


def test_apply_plan_writes_missing_and_stale_then_prunes_orphans():
    """测试点：apply 只写 missing+stale、只在 prune 时删孤儿，且计数准确。

    预置：plan(missing=[2], stale=[3], orphan=[9])、transport 记录请求；
    步骤：apply_plan(prune=True)；预期：PUT 两条（2、3）、DELETE 一条（9），
    orphan 的源端快照不会被写入。
    """
    calls: list[tuple[str, str, dict | None]] = []

    def transport(url, method="GET", body=None, **_kwargs):
        calls.append((url, method, body))
        return 200, {"result": "ok"}

    plan = reconcile_es.ReconcilePlan(missing=[2], stale=[3], orphan=[9])
    expected = {
        2: {"status": "APPROVED", "title": "two"},
        3: {"status": "APPROVED", "title": "three"},
    }

    applied = reconcile_es.apply_plan(
        plan, expected, "http://es", "notes", prune=True, transport=transport
    )

    assert applied == {"written": 2, "deleted": 1}
    puts = [call for call in calls if call[1] == "PUT"]
    deletes = [call for call in calls if call[1] == "DELETE"]
    assert [call[0] for call in puts] == [
        "http://es/notes/_doc/2?refresh=true",
        "http://es/notes/_doc/3?refresh=true",
    ]
    assert puts[0][2] == expected[2]
    assert [call[0] for call in deletes] == ["http://es/notes/_doc/9?refresh=true"]


def test_apply_plan_skips_orphans_without_prune():
    """测试点：不加 --prune 时绝不删除孤儿文档（默认行为必须无破坏性）。

    预置：plan 含 orphan；步骤：apply_plan(prune=False)；预期：deleted=0 且无 DELETE 请求。
    """
    calls: list[str] = []

    def transport(url, method="GET", body=None, **_kwargs):
        calls.append(method)
        return 200, {}

    plan = reconcile_es.ReconcilePlan(orphan=[9])

    applied = reconcile_es.apply_plan(
        plan, {}, "http://es", "notes", prune=False, transport=transport
    )

    assert applied == {"written": 0, "deleted": 0}
    assert "DELETE" not in calls


def test_apply_plan_treats_delete_404_as_success():
    """测试点：删除不存在的文档应视为达成目标（幂等），不能中断整批修复。

    预置：transport 对 DELETE 返回 404；步骤：apply_plan(prune=True)；
    预期：不抛错且 deleted 计为 1——重复执行同一份计划不会失败。
    """

    def transport(url, method="GET", body=None, **_kwargs):
        return (404, {"result": "not_found"}) if method == "DELETE" else (200, {})

    plan = reconcile_es.ReconcilePlan(orphan=[9])

    applied = reconcile_es.apply_plan(
        plan, {}, "http://es", "notes", prune=True, transport=transport
    )

    assert applied["deleted"] == 1


def test_apply_plan_raises_on_index_failure():
    """测试点：写索引返回非 2xx 必须抛错，不能把失败当成功统计。

    预置：transport 对 PUT 返回 503；步骤：apply_plan；预期：RuntimeError 且消息含状态码，
    否则「修复成功」的结论会掩盖 ES 不可用。
    """
    def transport(url, method="GET", body=None, **_kwargs):
        return 503, {"error": "unavailable"}

    plan = reconcile_es.ReconcilePlan(missing=[2])
    expected = {2: {"status": "APPROVED", "title": "two"}}

    try:
        reconcile_es.apply_plan(
            plan, expected, "http://es", "notes", prune=False, transport=transport
        )
    except RuntimeError as exc:
        assert "503" in str(exc)
    else:  # pragma: no cover - 断言失败路径
        raise AssertionError("expected RuntimeError on non-2xx index response")


def test_load_indexed_pages_through_scroll_and_releases_context():
    """测试点：scroll 必须完整翻页并主动释放上下文。

    预置：首屏 2 条、第二屏 1 条、第三屏空；步骤：load_indexed；
    预期：三批合并为 3 条，且最后发出 DELETE /_search/scroll 释放上下文。
    """
    responses = [
        (200, {"_scroll_id": "s1", "hits": {"hits": [
            {"_id": "1", "_source": {"status": "APPROVED"}},
            {"_id": "2", "_source": {"status": "APPROVED"}},
        ]}}),
        (200, {"_scroll_id": "s2", "hits": {"hits": [
            {"_id": "3", "_source": {"status": "REJECTED"}},
        ]}}),
        (200, {"_scroll_id": "s2", "hits": {"hits": []}}),
    ]
    seen: list[tuple[str, str]] = []

    def transport(url, method="GET", body=None, **_kwargs):
        seen.append((url, method))
        if method == "DELETE":
            # 释放滚动上下文的请求不在响应队列里，单独返回成功。
            return 200, {"succeeded": True}
        return responses.pop(0)

    indexed = reconcile_es.load_indexed("http://es", "notes", transport=transport)

    assert sorted(indexed) == [1, 2, 3]
    assert indexed[3]["status"] == "REJECTED"
    assert seen[-1] == ("http://es/_search/scroll", "DELETE")


def test_load_indexed_ignores_non_numeric_ids():
    """测试点：非整数 _id 的历史脏数据应被忽略而不是让整个对账失败。

    预置：首屏含 _id="legacy-x"，第二屏为空（scroll 结束）；
    步骤：load_indexed；预期：只保留数字 id。
    """
    responses = [
        (200, {"_scroll_id": "s1", "hits": {"hits": [
            {"_id": "legacy-x", "_source": {"status": "APPROVED"}},
            {"_id": "7", "_source": {"status": "APPROVED"}},
        ]}}),
        (200, {"_scroll_id": "s1", "hits": {"hits": []}}),
    ]

    def transport(url, method="GET", body=None, **_kwargs):
        if method == "DELETE":
            return 200, {}
        return responses.pop(0)

    indexed = reconcile_es.load_indexed("http://es", "notes", transport=transport)

    assert list(indexed) == [7]


def test_summarize_marks_drift_as_not_ok():
    """测试点：摘要里的 ok 必须由 has_drift 决定，供调度器直接判定。

    预置：存在 orphan 的计划；步骤：summarize；预期：ok=False，plan 字段完整。
    """
    plan = reconcile_es.ReconcilePlan(orphan=[9], in_sync=2)

    summary = reconcile_es.summarize(plan, {"written": 0, "deleted": 0})

    assert summary["ok"] is False
    assert summary["plan"]["orphan"] == [9]
    assert summary["applied"] == {"written": 0, "deleted": 0}
