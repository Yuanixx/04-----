"""双塔 logQ 纠偏与导出候选门控的口径测试。

被测对象：``ml/scripts/train_two_tower.py``。这里锁定五件事：候选采样概率必须是
「全部曝光行」计数加平滑后归一（不是只看正反馈）；关闭开关时 logits/损失与旧实现
逐位一致；打开后高频物品的 logit 被压低、低频物品相对抬高；纠偏项按真实物品下标
gather 而不是 batch 内位置，且补齐的无效负例不会因为减了 log_q 重新可用；导出过滤
后 npy 行数与 id_mapping 键数严格一致。
"""

import numpy as np
import pandas as pd
import pytest

from scripts.train_two_tower import (
    candidate_log_q,
    encode_interactions,
    export_note_selection,
    validate_correction_options,
)


def _frame(rows: list[dict]) -> pd.DataFrame:
    """补齐 canonical 必需列，构造曝光表（缺省事件类型为 view）。"""
    frame = pd.DataFrame(rows)
    defaults = {"event_type": "view", "timestamp": 1, "position": 1, "dwell_time": 0}
    for column, value in defaults.items():
        if column not in frame.columns:
            frame[column] = value
    frame["event_type"] = frame["event_type"].fillna("view")
    return frame


def _exposure_frame() -> pd.DataFrame:
    """构造 101 高频 / 102 中频 / 103 只有曝光无正反馈的训练窗口。"""
    return _frame(
        [
            {"user_id": "u1", "note_id": "101", "event_type": "like"},
            {"user_id": "u1", "note_id": "102", "event_type": "like"},
            {"user_id": "u2", "note_id": "101"},
            {"user_id": "u3", "note_id": "101"},
            {"user_id": "u2", "note_id": "102"},
            {"user_id": "u1", "note_id": "101"},
            {"user_id": "u3", "note_id": "103"},
        ]
    )


def _legacy_in_batch_loss(logits, weights=None):
    """复刻改造前的实现，作为「关闭开关必须逐位一致」的对照。"""
    torch = pytest.importorskip("torch")
    per_row = torch.nn.functional.cross_entropy(
        logits, torch.arange(logits.size(0), dtype=torch.long), reduction="none"
    )
    if weights is None:
        return per_row.mean()
    return (per_row * weights).sum() / weights.sum()


def test_log_q_uses_all_exposure_rows_with_alpha_smoothing():
    """测试点：q_i 用训练窗口内全部曝光行计数加平滑后归一，不能只看正反馈。

    预置：101 曝光 4 行（1 条 like + 3 条 view）、102 曝光 2 行、103 曝光 1 行；
    步骤：alpha=1 取 log_q；预期：log_q 等于 log((count+1)/(sum+3))，且 exp 求和
    为 1。防止把「正反馈次数」当成采样概率——那会把 103 的 q 算成 0。
    """
    frame = _exposure_frame()
    encoded = encode_interactions(frame, item_vocab="all")
    note_to_idx = encoded["note_to_idx"]
    log_q = candidate_log_q(frame, note_to_idx, alpha=1.0)

    assert log_q.shape == (len(note_to_idx),)
    counts = {"101": 4, "102": 2, "103": 1}
    total = sum(counts.values())
    expected = {
        note: np.log((count + 1) / (total + 1 * len(note_to_idx)))
        for note, count in counts.items()
    }
    for note, index in note_to_idx.items():
        assert log_q[index] == pytest.approx(expected[note], rel=1e-6)
    assert float(np.exp(log_q).sum()) == pytest.approx(1.0, rel=1e-6)


def test_alpha_controls_how_far_log_q_moves_from_uniform():
    """测试点：alpha 越大，log_q 越接近均匀 -log V，分布被抹平。

    预置：同一曝光表；步骤：分别用 alpha=1 与 alpha=1e6 取 log_q；预期：大 alpha
    下各物品 log_q 的极差显著更小，且都约等于 -log V。防止平滑项只加在分子上让
    概率总和不归一。
    """
    frame = _exposure_frame()
    encoded = encode_interactions(frame, item_vocab="all")
    vocab_size = len(encoded["note_to_idx"])

    small = candidate_log_q(frame, encoded["note_to_idx"], alpha=1.0)
    large = candidate_log_q(frame, encoded["note_to_idx"], alpha=1e6)

    assert float(large.max() - large.min()) < float(small.max() - small.min())
    assert float(np.exp(large).sum()) == pytest.approx(1.0, rel=1e-6)
    for value in large:
        assert float(value) == pytest.approx(-np.log(vocab_size), rel=1e-4)


def test_correction_off_is_bitwise_identical_to_legacy_loss():
    """测试点：不传 log_q（或传全零）时，损失必须与旧实现逐位一致。

    预置：固定种子生成的单位向量与权重；步骤：分别调用新实现与复刻的旧公式；
    预期：``torch.equal`` 为真。防止给 logits 加一个空操作也让浮点结果漂移，
    破坏历史实验结果的可复现性。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import TEMPERATURE, in_batch_softmax_loss

    torch.manual_seed(11)
    user = torch.nn.functional.normalize(torch.randn(6, 8), dim=1)
    note = torch.nn.functional.normalize(torch.randn(6, 8), dim=1)
    weights = torch.tensor([1.0, 2.0, 1.0, 1.0, 3.0, 1.0])

    legacy = _legacy_in_batch_loss(torch.mm(user, note.T) / TEMPERATURE, weights)
    assert torch.equal(in_batch_softmax_loss(user, note, weights=weights), legacy)
    assert torch.equal(
        in_batch_softmax_loss(user, note, weights=weights, log_q=None), legacy
    )
    assert torch.equal(
        in_batch_softmax_loss(user, note, weights=weights, log_q=torch.zeros(6)),
        legacy,
    )


def test_correction_lowers_logits_of_frequent_candidates():
    """测试点：打开纠偏后，高频物品的相对 logit 被压低、低频物品被抬高。

    预置：所有候选向量同向（未纠偏 logits 逐列相同）与 log_q=[-1,-3,-2,-5]；
    步骤：算带纠偏的损失，并用同一公式手算 corrected logits，再去掉每行的公共
    平移量；预期：损失等于手算交叉熵（1e-6），去均值后第 0 列（最高频）低于基线、
    第 3 列（最低频）高于第 0 列。减 log_q 会整体抬高所有列，softmax 只关心相对
    差异，所以必须看去均值后的量。防止把 log_q 加反方向或按 batch 内位置对齐。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import TEMPERATURE, in_batch_softmax_loss

    torch.manual_seed(5)
    user = torch.nn.functional.normalize(torch.randn(4, 8), dim=1)
    identical = torch.nn.functional.normalize(torch.ones(4, 8), dim=1)
    log_q = torch.tensor([-1.0, -3.0, -2.0, -5.0])

    base_logits = torch.mm(user, identical.T) / TEMPERATURE
    corrected = base_logits - log_q
    expected = _legacy_in_batch_loss(corrected)
    loss = in_batch_softmax_loss(user, identical, log_q=log_q)

    assert float(abs(loss - expected)) < 1e-6
    assert not torch.equal(loss, in_batch_softmax_loss(user, identical))
    assert float(base_logits[0, 0]) == pytest.approx(float(base_logits[0, 3]), rel=1e-6)

    base_centered = base_logits[0] - base_logits[0].mean()
    corrected_centered = corrected[0] - corrected[0].mean()
    assert float(corrected_centered[0]) < float(base_centered[0])
    assert float(corrected_centered[3]) > float(corrected_centered[0])


def test_exposure_correction_keeps_padded_negatives_masked():
    """测试点：补齐的无效负例位置不能被 log_q 抬高成可被选中的负类。

    预置：第 2 个负例列是补齐位，其向量与该用户完全同向（不 mask 就是最强负例），
    且其 log_q 取极小值（减下去等于 +100 logit）；步骤：分别用 2 列（含补齐）与
    只含有效列的 1 列算带纠偏的曝光损失；预期：两者相等（1e-6）。防止先 mask
    后减 log_q，让 -1e4 被抬回可用区间。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import exposure_softmax_loss

    torch.manual_seed(7)
    user = torch.nn.functional.normalize(torch.randn(2, 8), dim=1)
    positives = torch.nn.functional.normalize(torch.randn(2, 8), dim=1)
    valid_negative = torch.nn.functional.normalize(torch.randn(2, 1, 8), dim=2)
    padded = user.detach().clone().unsqueeze(1)
    negatives = torch.cat([valid_negative, padded], dim=1)
    mask = torch.tensor([[True, False], [True, False]])
    positive_log_q = torch.tensor([-1.0, -2.0])

    padded_log_q = torch.cat(
        [positive_log_q, torch.tensor([[-1.5, -100.0], [-2.5, -100.0]]).reshape(-1)]
    )
    loss_with_padding = exposure_softmax_loss(
        user, positives, negatives, mask, log_q=padded_log_q
    )

    kept_log_q = torch.cat(
        [positive_log_q, torch.tensor([[-1.5], [-2.5]]).reshape(-1)]
    )
    loss_without_padding = exposure_softmax_loss(
        user,
        positives,
        valid_negative,
        torch.ones(2, 1, dtype=torch.bool),
        log_q=kept_log_q,
    )

    assert float(abs(loss_with_padding - loss_without_padding)) < 1e-6


def test_training_loop_gathers_log_q_by_item_index_not_batch_position():
    """测试点：训练循环必须用真实物品下标 gather log_q，不能用 batch 内位置。

    预置：一个 note_ids 被打乱成 [3,1,4,0] 的单 batch，log_q 按物品下标递减；
    步骤：用 log_q 跑一个 epoch，并在同参数的影子模型上按 log_q[note_ids] 手算；
    预期：两者损失相等（1e-5）。如果实现按下标位置取值，损失会明显不同。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import (
        TEMPERATURE,
        TwoTower,
        _train_one_epoch,
    )

    torch.manual_seed(13)
    model = TwoTower(num_users=4, num_notes=5)
    reference = TwoTower(num_users=4, num_notes=5)
    reference.load_state_dict(model.state_dict())
    optimizer = torch.optim.Adam(model.parameters(), lr=0.01)

    user_ids = torch.arange(4, dtype=torch.long)
    user_feats = torch.randn(4, 32)
    note_ids = torch.tensor([3, 1, 4, 0])
    note_feats = torch.randn(4, 32)
    batch = (
        user_ids,
        user_feats,
        note_ids,
        note_feats,
        torch.ones(4),
        torch.zeros((4, 0), dtype=torch.long),
    )
    log_q = torch.tensor([-0.5, -1.5, -2.5, -3.5, -4.5])

    loss = _train_one_epoch(
        model,
        [batch],
        optimizer,
        torch.device("cpu"),
        log_q=log_q,
        grad_clip=0.0,
    )

    reference.train()
    with torch.no_grad():
        user_vecs = reference.forward_user(user_ids, user_feats)
        note_vecs = reference.forward_note(note_ids, note_feats)
        expected = _legacy_in_batch_loss(
            torch.mm(user_vecs, note_vecs.T) / TEMPERATURE - log_q[note_ids]
        )
    assert loss == pytest.approx(float(expected), rel=1e-5, abs=1e-6)


def test_export_selection_filters_by_positives_and_keeps_rows_aligned(tmp_path):
    """测试点：导出过滤后 npy 行数与 id_mapping 键数一致，阈值 0 时不过滤。

    预置：103 只有曝光没有正反馈；步骤：分别用阈值 1 与 0 取导出选择，并用阈值 1
    的选择导出一份 npy；预期：阈值 1 剔除 103 且映射键为 {101,102}、行号连续，
    npy 行数等于映射键数，用户向量不受影响；阈值 0 不剔除任何物品。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import TwoTower, _export_embeddings

    frame = _exposure_frame()
    encoded = encode_interactions(frame, item_vocab="all")
    note_to_idx = encoded["note_to_idx"]
    assert "103" in note_to_idx

    unfiltered = export_note_selection(encoded, 0)
    assert unfiltered[2] == 0
    assert list(unfiltered[1]) == list(note_to_idx)
    assert list(unfiltered[0]) == list(range(len(note_to_idx)))
    default_indices, default_mapping, default_filtered = export_note_selection(
        encoded
    )
    assert default_filtered == 0
    assert list(default_indices) == list(unfiltered[0])
    assert default_mapping == unfiltered[1]

    indices, mapping, filtered = export_note_selection(encoded, 1)
    assert filtered == 1
    assert set(mapping) == {"101", "102"}
    assert sorted(mapping.values()) == [0, 1]
    assert list(indices) == [note_to_idx["101"], note_to_idx["102"]]

    torch.manual_seed(17)
    model = TwoTower(
        num_users=len(encoded["user_to_idx"]), num_notes=len(note_to_idx)
    )
    user_path, note_path = _export_embeddings(
        model, encoded, tmp_path, torch.device("cpu"), note_indices=indices
    )
    note_emb = np.load(note_path)
    user_emb = np.load(user_path)
    assert note_emb.shape[0] == len(mapping) == len(indices)
    assert user_emb.shape[0] == len(encoded["user_to_idx"])


def test_invalid_correction_options_raise():
    """测试点：负的 logq-alpha 与负的 export-min-positives 必须明确报错。

    预置：两组非法参数；步骤：调参数校验与两个纯函数；预期：都抛 ValueError 且
    信息里点明出错字段。防止负号被当成合法配置静默跑完一整轮训练，或把负阈值
    当成「全部剔除」导出空词表。
    """
    frame = _exposure_frame()
    encoded = encode_interactions(frame, item_vocab="all")
    note_to_idx = encoded["note_to_idx"]

    with pytest.raises(ValueError, match="logq-alpha"):
        validate_correction_options(logq_alpha=-0.1, export_min_positives=0)
    with pytest.raises(ValueError, match="export-min-positives"):
        validate_correction_options(logq_alpha=1.0, export_min_positives=-1)
    with pytest.raises(ValueError, match="alpha"):
        candidate_log_q(frame, note_to_idx, alpha=-1.0)
    with pytest.raises(ValueError, match="export_min_positives"):
        export_note_selection(encoded, -1)


def test_cli_flags_default_to_previous_behaviour():
    """测试点：两个新开关默认关闭/不生效，旧训练命令行为完全不变。

    预置：只传 --smoke-test；步骤：解析参数；预期：logq_correction=False、
    logq_alpha=1.0、export_min_positives=0；显式传参能落到 namespace。
    """
    torch = pytest.importorskip("torch")  # noqa: F841 - 确认训练依赖可用
    from scripts.train_two_tower import parse_args

    defaults = parse_args(["--smoke-test"])
    assert defaults.logq_correction is False
    assert defaults.logq_alpha == pytest.approx(1.0)
    assert defaults.export_min_positives == 0

    explicit = parse_args(
        [
            "--smoke-test",
            "--logq-correction",
            "--logq-alpha",
            "2.5",
            "--export-min-positives",
            "3",
        ]
    )
    assert explicit.logq_correction is True
    assert explicit.logq_alpha == pytest.approx(2.5)
    assert explicit.export_min_positives == 3
