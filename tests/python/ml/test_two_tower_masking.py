"""同用户多正例的屏蔽语义测试。

batch 内同一个用户出现多条正例是正常现象（Qilin 平均每用户 13 条）。这些正例
互相之间不能当负例，否则训练目标会教模型把用户自己喜欢的东西推开。这里锁定
行为：给出 ``user_ids`` 时只屏蔽「非对角线的同用户列」，对角线目标保持不变。
"""

from __future__ import annotations

import pytest

torch = pytest.importorskip("torch")

from scripts.train_two_tower import (  # noqa: E402
    exposure_softmax_loss,
    in_batch_softmax_loss,
    mask_cross_user_positives,
)


def _unit_batch(batch: int, dim: int = 8):
    """构造可复现的单位向量批次。"""
    generator = torch.Generator().manual_seed(7)
    vectors = torch.randn(batch, dim, generator=generator)
    return torch.nn.functional.normalize(vectors, p=2, dim=1)


def _aligned_pair(dim: int = 8):
    """两个几乎同向的正例向量：不做屏蔽时它们会互相成为最难的负例。"""
    first = torch.zeros(dim)
    first[0] = 1.0
    second = first.clone()
    second[1] = 0.01
    second = torch.nn.functional.normalize(second, p=2, dim=0)
    return first, second


class TestMaskHelper:
    """屏蔽矩阵的形状与位置。"""

    def test_blocks_only_offdiagonal_same_user_columns(self):
        logits = torch.zeros(3, 3)
        user_ids = torch.tensor([0, 0, 1])

        masked = mask_cross_user_positives(logits, user_ids)

        # (0,1) 与 (1,0) 被屏蔽，(0,0)/(1,1) 目标列与不同用户列保持 0。
        assert masked[0, 1].item() == pytest.approx(-1e4)
        assert masked[1, 0].item() == pytest.approx(-1e4)
        assert masked[0, 0].item() == 0.0
        assert masked[1, 1].item() == 0.0
        assert masked[2, 0].item() == 0.0

    def test_pads_negative_columns_for_exposure_candidates(self):
        logits = torch.zeros(2, 6)
        user_ids = torch.tensor([0, 0])

        masked = mask_cross_user_positives(logits, user_ids)

        assert masked.shape == (2, 6)
        assert masked[0, 1].item() == pytest.approx(-1e4)
        # 后 4 列是显式负例，不能被这条规则屏蔽。
        assert torch.equal(masked[:, 2:], torch.zeros(2, 4))


class TestLossIntegration:
    """屏蔽后损失下降，且对角线目标仍然可学。"""

    def test_masking_lowers_loss_when_same_user_positives_collide(self):
        first, second = _aligned_pair()
        user_vecs = torch.stack([first, first])
        note_vecs = torch.stack([first, second])
        user_ids = torch.tensor([0, 0])

        unmasked = in_batch_softmax_loss(user_vecs, note_vecs)
        masked = in_batch_softmax_loss(user_vecs, note_vecs, user_ids=user_ids)

        # 两个正例几乎同向时，不屏蔽会把其中一个当负例，损失接近 ln2。
        assert unmasked.item() == pytest.approx(0.6931, abs=1e-3)
        assert masked.item() < 1e-3
        assert torch.isfinite(masked)

    def test_distinct_users_are_unaffected(self):
        user_vecs = _unit_batch(3)
        note_vecs = _unit_batch(3)
        user_ids = torch.tensor([0, 1, 2])

        unmasked = in_batch_softmax_loss(user_vecs, note_vecs)
        masked = in_batch_softmax_loss(user_vecs, note_vecs, user_ids=user_ids)

        assert masked.item() == pytest.approx(unmasked.item(), rel=1e-6)

    def test_exposure_loss_masks_same_user_positive_column(self):
        first, second = _aligned_pair()
        user_vecs = torch.stack([first, first])
        positive_vecs = torch.stack([first, second])
        negative = torch.zeros(2, 1, 8)
        negative[:, :, 3] = 1.0
        negative_vecs = negative
        negative_mask = torch.ones(2, 1, dtype=torch.bool)
        user_ids = torch.tensor([0, 0])

        unmasked = exposure_softmax_loss(
            user_vecs, positive_vecs, negative_vecs, negative_mask
        )
        masked = exposure_softmax_loss(
            user_vecs, positive_vecs, negative_vecs, negative_mask, user_ids=user_ids
        )

        assert masked.item() < unmasked.item()
        assert torch.isfinite(masked)
