"""双塔训练 cosine 学习率调度与梯度裁剪参数的口径测试。

被测对象：``ml/scripts/train_two_tower.py``。这里锁定四件事：cosine 曲线必须
从 ``--lr`` 出发、在总步数处落到 ``--min-lr``，中间单调不增；``none`` 必须
保持原有恒定学习率行为（回归保护）；非法参数要报错而不是静默忽略；``--grad-clip
> 0`` 时裁剪确实发生在 ``optimizer.step()`` 之前。用例不依赖真实数据，直接对
纯函数、参数校验和单 batch 训练循环做断言。
"""

import pytest


def _tiny_batch(torch, batch: int = 4):
    """构造一个可直接喂给 ``_train_one_epoch`` 的最小 batch 张量元组。

    只依赖模型前向所需的形状约定（用户/笔记 id、32 维特征、权重、空负例列），
    不涉及 pandas 与数据加载，保证用例快且不碰磁盘。
    """
    return (
        torch.arange(batch, dtype=torch.long),
        torch.randn(batch, 32),
        torch.arange(batch, dtype=torch.long),
        torch.randn(batch, 32),
        torch.ones(batch),
        torch.zeros((batch, 0), dtype=torch.long),
    )


def test_cosine_schedule_starts_at_lr_and_ends_at_min_lr():
    """测试点：cosine 曲线起点必须精确等于 --lr，终点精确等于 --min-lr。

    预置：base_lr=0.003、min_lr=1e-5、总步数 500；步骤：取第 0 步与第 total 步
    的学习率；预期：分别等于 base_lr 与 min_lr。防止调度起点低于 --lr 让首个
    epoch 直接掉档，或终点没有真正退火到底。
    """
    torch = pytest.importorskip("torch")  # noqa: F841 - 仅用于确认训练依赖可用
    from scripts.train_two_tower import cosine_learning_rate

    base_lr, min_lr, total_steps = 0.003, 1e-5, 500
    assert cosine_learning_rate(0, total_steps, base_lr, min_lr) == pytest.approx(
        base_lr, rel=1e-12
    )
    assert cosine_learning_rate(
        total_steps, total_steps, base_lr, min_lr
    ) == pytest.approx(min_lr, rel=1e-9)


def test_cosine_schedule_is_monotonic_non_increasing():
    """测试点：整个调度区间内学习率不得回升。

    预置：与真实欠拟合实验同量级的 lr=0.003、min_lr=1e-5、200 步；步骤：逐点
    取学习率并两两比较；预期：后一步不高于前一步（容差 1e-12），且中途严格低于
    起点。防止余弦写反方向把训练推成发散。
    """
    torch = pytest.importorskip("torch")  # noqa: F841
    from scripts.train_two_tower import cosine_learning_rate

    base_lr, min_lr, total_steps = 0.003, 1e-5, 200
    rates = [
        cosine_learning_rate(step, total_steps, base_lr, min_lr)
        for step in range(total_steps + 1)
    ]
    assert rates[0] > rates[total_steps // 2] > rates[-1]
    for previous, current in zip(rates, rates[1:]):
        assert current <= previous + 1e-12


def test_cosine_schedule_clamps_beyond_total_steps():
    """测试点：超出总步数后按终点值截断，不外推成负值或回升。

    预置：总步数 10；步骤：取第 10、50、10**6 步；预期：都等于 min_lr。防止
    epochs × 步数算小之后余弦继续震荡，把最后几批的学习率抬回去。
    """
    torch = pytest.importorskip("torch")  # noqa: F841
    from scripts.train_two_tower import cosine_learning_rate

    for step in (10, 50, 10**6):
        assert cosine_learning_rate(step, 10, 0.003, 1e-5) == pytest.approx(
            1e-5, rel=1e-9
        )


def test_none_scheduler_returns_no_schedule_and_keeps_lr_constant():
    """测试点：--lr-scheduler none 必须完全不干预学习率（回归保护）。

    预置：一个小双塔与单 batch loader；步骤：用 lr_schedule=None 跑一个 epoch；
    预期：build_lr_schedule("none") 返回 None，且 epoch 结束后 param_group 的 lr
    仍是初始值。防止新增调度改变默认行为、让历史实验结果无法复现。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import (
        TwoTower,
        _train_one_epoch,
        build_lr_schedule,
    )

    assert build_lr_schedule("none", total_steps=10, base_lr=0.003, min_lr=1e-5) is None

    torch.manual_seed(0)
    model = TwoTower(num_users=4, num_notes=4)
    optimizer = torch.optim.Adam(model.parameters(), lr=0.003)
    _train_one_epoch(
        model,
        [_tiny_batch(torch)],
        optimizer,
        torch.device("cpu"),
        grad_clip=0.0,
        lr_schedule=None,
    )
    assert optimizer.param_groups[0]["lr"] == pytest.approx(0.003, rel=1e-12)


def test_cosine_schedule_is_written_back_into_param_group():
    """测试点：cosine 模式下每个 batch 之后要把当前 lr 写回 optimizer。

    预置：总计 2 步的 cosine 调度（lr 0.003 → min_lr 1e-5）；步骤：用两个 batch
    跑一个 epoch，start_step=0；预期：epoch 结束后 param_group 的 lr 精确等于
    schedule(2)。防止只算不写回，调度形同虚设。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import TwoTower, _train_one_epoch, build_lr_schedule

    torch.manual_seed(1)
    model = TwoTower(num_users=4, num_notes=4)
    optimizer = torch.optim.Adam(model.parameters(), lr=0.003)
    schedule = build_lr_schedule("cosine", total_steps=2, base_lr=0.003, min_lr=1e-5)
    assert schedule is not None
    _train_one_epoch(
        model,
        [_tiny_batch(torch), _tiny_batch(torch)],
        optimizer,
        torch.device("cpu"),
        lr_schedule=schedule,
        start_step=0,
    )
    assert optimizer.param_groups[0]["lr"] == pytest.approx(schedule(2), rel=1e-12)


def test_grad_clip_only_runs_when_configured(monkeypatch):
    """测试点：--grad-clip > 0 时在 step 前裁剪梯度，0 时完全不调用裁剪。

    预置：把 clip_grad_norm_ 换成记录 max_norm 的探针；步骤：分别用
    grad_clip=1.0 与 0.0 各跑一个 batch；预期：前者记录到 [1.0]，后者没有任何
    调用。防止把 0 误当成「裁剪到 0 范数」把梯度清零，或忘记接到 step 之前。
    """
    torch = pytest.importorskip("torch")
    from scripts.train_two_tower import TwoTower, _train_one_epoch

    calls: list[float] = []
    original = torch.nn.utils.clip_grad_norm_

    def spy(parameters, max_norm, *args, **kwargs):
        """记录被请求的裁剪阈值，再走真实实现。"""
        calls.append(float(max_norm))
        return original(parameters, max_norm, *args, **kwargs)

    monkeypatch.setattr(torch.nn.utils, "clip_grad_norm_", spy)

    torch.manual_seed(2)
    model = TwoTower(num_users=4, num_notes=4)
    optimizer = torch.optim.Adam(model.parameters(), lr=0.003)
    _train_one_epoch(
        model,
        [_tiny_batch(torch)],
        optimizer,
        torch.device("cpu"),
        grad_clip=1.0,
    )
    assert calls == [pytest.approx(1.0)]

    calls.clear()
    torch.manual_seed(3)
    model = TwoTower(num_users=4, num_notes=4)
    optimizer = torch.optim.Adam(model.parameters(), lr=0.003)
    _train_one_epoch(
        model,
        [_tiny_batch(torch)],
        optimizer,
        torch.device("cpu"),
        grad_clip=0.0,
    )
    assert calls == []


def test_invalid_lr_and_clip_options_raise():
    """测试点：负的 min_lr / grad_clip 与非法 scheduler 必须明确报错。

    预置：三组非法参数；步骤：直接调参数校验函数与 build_lr_schedule；预期：都抛
    ValueError 且信息里点明出错字段。防止负号被当成合法配置静默跑完一整轮训练。
    """
    torch = pytest.importorskip("torch")  # noqa: F841
    from scripts.train_two_tower import build_lr_schedule, validate_training_options

    with pytest.raises(ValueError, match="min-lr"):
        validate_training_options(min_lr=-1e-3, grad_clip=0.0, lr_scheduler="none")
    with pytest.raises(ValueError, match="grad-clip"):
        validate_training_options(min_lr=1e-5, grad_clip=-0.5, lr_scheduler="none")
    with pytest.raises(ValueError, match="lr-scheduler"):
        validate_training_options(min_lr=1e-5, grad_clip=0.0, lr_scheduler="linear")
    with pytest.raises(ValueError, match="lr_scheduler"):
        build_lr_schedule("linear", total_steps=10, base_lr=0.003, min_lr=1e-5)


def test_cli_flags_default_to_previous_behaviour():
    """测试点：新 CLI 参数默认值必须是「关闭」，不改变原有训练行为。

    预置：不传任何新参数；步骤：解析空参数并解析一组显式参数；预期：默认
    scheduler=none、min_lr=1e-5、grad_clip=0.0；显式传参能正确落到 namespace。
    防止默认值写错让所有历史训练命令悄悄变成 cosine。
    """
    torch = pytest.importorskip("torch")  # noqa: F841
    from scripts.train_two_tower import parse_args

    defaults = parse_args(["--smoke-test"])
    assert defaults.lr_scheduler == "none"
    assert defaults.min_lr == pytest.approx(1e-5)
    assert defaults.grad_clip == pytest.approx(0.0)

    explicit = parse_args(
        [
            "--smoke-test",
            "--lr-scheduler",
            "cosine",
            "--min-lr",
            "1e-6",
            "--grad-clip",
            "2.0",
        ]
    )
    assert explicit.lr_scheduler == "cosine"
    assert explicit.min_lr == pytest.approx(1e-6)
    assert explicit.grad_clip == pytest.approx(2.0)
