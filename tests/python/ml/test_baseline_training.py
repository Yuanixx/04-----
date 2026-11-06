"""test_baseline_training — 训练管线单元测试

守护数据契约、特征维度、切分逻辑、基础训练流程不回归。
所有测试用临时目录隔离，跑完自动清理，不依赖真实数据，smoke数据自动生成。
重点测：50/500维度对齐、时间切分、贝叶斯平滑、各模型smoke能跑通。
测试隔离在 TemporaryDirectory 中，断言文件契约、维度和确定性，不覆盖真实数据分布、
线上吞吐或 GPU 数值稳定性；smoke 使用合成样本，不等价于生产质量。
"""

import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import pandas as pd

from scripts.baseline_data import (
    ARTIFACT_SCHEMA_VERSION,
    COARSE_CONTRACT_VERSION,
    COARSE_DIM,
    EVENT_LABELS,
    FINE_DIM,
    EMBEDDING_DIM,
    bayes_smooth,
    build_baseline_artifacts,
    build_coarse_feature_frame,
    build_fine_feature_frame,
    build_feature_frame,
    load_or_create_interactions,
    select_positive_interactions,
    time_based_split,
    stable_hash,
    write_metadata,
    validate_interactions,
)
from scripts.dataset_import import PUBLIC_DATASET_ADAPTERS


class BaselineTrainingTest(unittest.TestCase):
    """覆盖基线训练的数据契约、切分、导出和轻量训练路径。"""

    def test_feature_dimensions_correct(self):
        """测试点：特征维度常量在契约版本不变时应保持固定。

        预置：直接读取 baseline_data 导出的维度常量；步骤：与 50/500/128 契约
        值及 6 个事件标签逐一断言；预期：完全一致。任何漂移都意味着线上模型
        与离线制品的输入维度失配。
        """
        self.assertEqual(COARSE_DIM, 50)
        self.assertEqual(FINE_DIM, 500)
        self.assertEqual(EMBEDDING_DIM, 128)
        self.assertEqual(len(EVENT_LABELS), 6)  # 加了share一共6个任务

    def test_bayes_smooth_works(self):
        """测试点：贝叶斯平滑在零曝光时应退化为先验均值，样本充足时收敛真实 CTR。

        预置：0 曝光、100 曝光 10 点击、1000 曝光 100 点击三组输入；步骤：以
        prior_mean=0.05/prior_count=10 调用并比对解析解；预期：零样本返回先验
        均值、中样本等于 (10+0.5)/(100+10)、大样本与真实值误差 <0.01。防止低
        曝光物料的 CTR 估计被 0 除崩溃或被极端值主导。
        """
        # 0样本返回先验
        self.assertAlmostEqual(
            bayes_smooth(0, 0, prior_mean=0.05, prior_count=10), 0.05
        )
        # 100曝光10点击是0.1
        self.assertAlmostEqual(
            bayes_smooth(10, 100, prior_mean=0.05, prior_count=10),
            (10 + 0.5) / (100 + 10),
        )
        # 样本越多越接近真实值
        self.assertAlmostEqual(
            bayes_smooth(100, 1000, prior_mean=0.05, prior_count=10),
            100 / 1000,
            delta=0.01,
        )

    def test_stable_hash_consistent(self):
        """测试点：stable_hash 对同一输入应跨进程稳定，且输出落在 [0,1)。

        预置：相同与不同的 (user, note, salt) 组合；步骤：重复哈希并比较；
        预期：同输入两次结果相等、值域合法、不同输入（大概率）不等。该函数
        决定特征分桶与切分，若依赖 Python 内建 hash 的随机化会破坏可复现性。
        """
        h1 = stable_hash("user1", "note1", 0, mod=1000)
        h2 = stable_hash("user1", "note1", 0, mod=1000)
        self.assertEqual(h1, h2)
        # 输出在0~1之间
        self.assertTrue(0 <= h1 < 1)
        # 不同输入hash值不一样（大概率）
        h3 = stable_hash("user2", "note1", 0, mod=1000)
        self.assertNotEqual(h1, h3)

    def test_load_or_create_interactions(self):
        """测试点：load_or_create_interactions 读 CSV 时应保留全部行与规范列。

        预置：三行合法交互 CSV（覆盖 view/click/like 与双设备）；步骤：以
        min_rows=3 加载；预期：返回 3 行且 share 标签在 EVENT_LABELS 中。文件
        缺失时该函数会自动生成 smoke 数据，本测试锁定"有文件优先用文件"。
        """
        with TemporaryDirectory() as tmp:
            csv_path = Path(tmp) / "interactions.csv"
            # 写个测试CSV
            pd.DataFrame(
                [
                    {
                        "user_id": 1,
                        "note_id": 10,
                        "event_type": "view",
                        "timestamp": 1000,
                        "position": 1,
                        "dwell_time": 5,
                        "category_id": 1,
                        "author_id": 100,
                        "device_id": "ios",
                    },
                    {
                        "user_id": 1,
                        "note_id": 11,
                        "event_type": "click",
                        "timestamp": 1001,
                        "position": 2,
                        "dwell_time": 20,
                        "category_id": 2,
                        "author_id": 100,
                        "device_id": "ios",
                    },
                    {
                        "user_id": 2,
                        "note_id": 10,
                        "event_type": "like",
                        "timestamp": 1002,
                        "position": 1,
                        "dwell_time": 30,
                        "category_id": 1,
                        "author_id": 101,
                        "device_id": "android",
                    },
                ]
            ).to_csv(csv_path, index=False)
            df = load_or_create_interactions(csv_path, min_rows=3)
            self.assertEqual(len(df), 3)
            self.assertIn("share", EVENT_LABELS)  # share标签在

    def test_interaction_ids_reject_missing_and_blank_values(self):
        """测试点：validate_interactions 应拒绝缺失/空白 ID 而非字符串化成 'nan'。

        预置：user_id/note_id 分别取 None、None、纯空格、空串的四种坏行；步骤：
        subTest 逐一校验；预期：全部抛出消息含"不能为空"的 ValueError。防止
        'nan' 字符串 ID 混入训练集并与线上映射错位。
        """
        base = {
            "event_type": "click",
            "timestamp": 1,
            "position": 1,
            "dwell_time": 0,
            "category_id": "",
            "author_id": "",
            "device_id": "web",
        }
        for user_id, note_id in [(None, "n1"), ("u1", None), (" ", "n1"), ("u1", "")]:
            with self.subTest(user_id=user_id, note_id=note_id):
                with self.assertRaisesRegex(ValueError, "不能为空"):
                    validate_interactions(
                        pd.DataFrame([{**base, "user_id": user_id, "note_id": note_id}])
                    )

    def test_retrieval_positives_exclude_views_and_honor_multi_hot_labels(self):
        """测试点：召回正例应排除纯 view，但保留带显式多热正标签的曝光行。

        预置：u1 的 view/click 与 u2 的 view+label_like=1 三行；步骤：调用
        select_positive_interactions；预期：仅 n2（click）与 n3（显式正标签）
        入选。锁定"行为正例 OR 标签正例"的共享召回语义。
        """
        data = pd.DataFrame(
            [
                {
                    "user_id": "u1",
                    "note_id": "n1",
                    "event_type": "view",
                    "timestamp": 1,
                    "label_ctr": 0,
                    "label_like": 0,
                },
                {
                    "user_id": "u1",
                    "note_id": "n2",
                    "event_type": "click",
                    "timestamp": 2,
                    "label_ctr": 0,
                    "label_like": 0,
                },
                {
                    "user_id": "u2",
                    "note_id": "n3",
                    "event_type": "view",
                    "timestamp": 3,
                    "label_ctr": 0,
                    "label_like": 1,
                },
            ]
        )

        positives = select_positive_interactions(data)

        self.assertEqual(list(positives["note_id"]), ["n2", "n3"])

    def test_time_based_split(self):
        """测试点：时间切分应按时间顺序前 80% 训练、后 20% 验证，不得随机打乱。

        预置：100 行时间戳严格递增的单用户交互；步骤：val_ratio=0.2 切分并
        检查索引范围与数量；预期：训练索引全部 <80、验证索引全部 >=80，数量
        80/20。随机切分会把未来行为泄漏进训练造成指标虚高。
        """
        df = pd.DataFrame(
            {
                "timestamp": list(range(1, 101)),
                "user_id": [1] * 100,
                "note_id": [2] * 100,
                "event_type": ["view"] * 100,
                "position": [1] * 100,
                "dwell_time": [0] * 100,
                "category_id": [1] * 100,
                "author_id": [100] * 100,
                "device_id": ["ios"] * 100,
            }
        )
        train_idx, val_idx = time_based_split(df, val_ratio=0.2)
        # 训练集索引都应该小于验证集索引（因为时间递增）
        self.assertTrue(np.all(train_idx < 80))
        self.assertTrue(np.all(val_idx >= 80))
        self.assertEqual(len(train_idx), 80)
        self.assertEqual(len(val_idx), 20)

    def test_time_based_split_rejects_invalid_or_non_separable_time_axes(self):
        """测试点：零时间轴、非法时间或不可分离的切点应直接报错。

        预置：全 0、全 1、含 NaN、含负数四种时间轴；步骤：subTest 逐一以
        val_ratio=0.2 切分；预期：全部抛 ValueError。防止把无时间信息的行伪装
        成时间外推参与验证。
        """
        base = pd.DataFrame(
            {
                "user_id": ["u1", "u2", "u3"],
                "note_id": ["n1", "n2", "n3"],
                "event_type": ["click", "click", "click"],
            }
        )
        for timestamps in ([0, 0, 0], [1, 1, 1], [1, np.nan, 3], [1, -2, 3]):
            with self.subTest(timestamps=timestamps):
                with self.assertRaises(ValueError):
                    time_based_split(base.assign(timestamp=timestamps), val_ratio=0.2)

    def test_time_based_split_keeps_equal_cutoff_timestamps_in_validation(self):
        """测试点：时间戳等于切点的行应整体划入验证集，保证训练/验证严格分离。

        预置：时间轴 [1,2,3,4,4]，末尾两行时间戳相同；步骤：val_ratio=0.2
        切分并比较两侧时间戳极值；预期：训练索引 [0,1,2]、验证索引 [3,4]，
        训练最大时间戳严格小于验证最小时间戳。防止同刻样本跨集泄漏。
        """
        data = pd.DataFrame({"timestamp": [1, 2, 3, 4, 4]})
        train_idx, val_idx = time_based_split(data, val_ratio=0.2)
        self.assertEqual(list(train_idx), [0, 1, 2])
        self.assertEqual(list(val_idx), [3, 4])
        self.assertLess(
            data.iloc[train_idx]["timestamp"].max(),
            data.iloc[val_idx]["timestamp"].min(),
        )

    def test_svd_evaluation_honors_multi_hot_positive_views(self):
        """测试点：SVD 召回评估应把带显式正标签的 view 行计为验证正例。

        预置：单用户单物品、embedding 与查询向量同向、一行 view+label_like=1；
        步骤：k=1 调用 evaluate_retrieval；预期：positive/known_positive 行数均
        为 1 且 HitRate@1=1.0。防止评估口径漏掉"无点击但有正标签"的样本。
        """
        from scripts.train_svd import evaluate_retrieval

        metrics = evaluate_retrieval(
            np.asarray([[1.0, 0.0]], dtype=np.float32),
            np.asarray([[1.0, 0.0]], dtype=np.float32),
            pd.DataFrame(
                [
                    {
                        "user_id": "u1",
                        "note_id": "n1",
                        "event_type": "view",
                        "timestamp": 2,
                        "label_like": 1,
                    }
                ]
            ),
            {"u1": 0},
            {"n1": 0},
            k=1,
        )

        self.assertEqual(metrics["positive_validation_rows"], 1.0)
        self.assertEqual(metrics["known_positive_validation_rows"], 1.0)
        self.assertEqual(metrics["hit_rate_at_k"], 1.0)

    def test_coarse_feature_frame_dimension(self):
        """测试点：粗排特征帧应严格 50 维且无缺失值。

        预置：seed=42 生成的 100 行 smoke 交互；步骤：构建特征帧并检查形状与
        NaN；预期：shape=(100, COARSE_DIM) 且全表无数值缺失。维度漂移会让线上
        模型加载失败或静默错位。
        """
        with TemporaryDirectory() as tmp:
            df = load_or_create_interactions(
                Path(tmp) / "smoke.csv", min_rows=100, seed=42
            )
            coarse_feats = build_coarse_feature_frame(df)
            self.assertEqual(coarse_feats.shape[1], COARSE_DIM)
            self.assertEqual(coarse_feats.shape[0], len(df))
            # 所有值都是数值型，没有NaN
            self.assertFalse(coarse_feats.isna().any().any())

    def test_fine_feature_frame_dimension(self):
        """测试点：精排特征帧应 500 维，且前 50 维与粗排特征逐列一致。

        预置：同一份 seed=42 的 smoke 交互分别构建粗/精排特征；步骤：比较形状
        并对粗排的每一列做全等断言；预期：精排 (N, FINE_DIM) 且前缀列数值完全
        相同。保证粗排模型可直接复用精排前缀特征。
        """
        with TemporaryDirectory() as tmp:
            df = load_or_create_interactions(
                Path(tmp) / "smoke.csv", min_rows=100, seed=42
            )
            fine_feats = build_fine_feature_frame(df)
            coarse_feats = build_coarse_feature_frame(df)
            self.assertEqual(fine_feats.shape[1], FINE_DIM)
            self.assertEqual(fine_feats.shape[0], len(df))
            # 前50维和粗排特征一致
            for col in coarse_feats.columns:
                np.testing.assert_array_almost_equal(
                    fine_feats[col].values, coarse_feats[col].values
                )

    def test_validation_labels_do_not_enter_train_fitted_aggregates(self):
        """测试点：篡改验证期标签不得影响仅用切点前历史拟合的聚合特征。

        预置：10 行时间递增交互，先以训练段为 stats_source 构建特征快照；步骤：
        把验证行三个标签改为 1 后重建特征；预期：两次特征矩阵逐元素相等。这是
        防标签泄漏（time-travel leakage）的关键不变量。
        """
        rows = []
        for index in range(10):
            rows.append(
                {
                    "user_id": f"u{index % 3}",
                    "note_id": f"n{index % 4}",
                    "event_type": "view",
                    "timestamp": 1_000 + index,
                    "position": 1,
                    "dwell_time": 0,
                    "category_id": f"c{index % 2}",
                    "author_id": f"a{index % 2}",
                    "device_id": "web",
                    "label_ctr": 0,
                    "label_like": 0,
                    "label_collect": 0,
                    "label_dwell": 0,
                    "label_comment": 0,
                    "label_share": 0,
                }
            )
        data = pd.DataFrame(rows)
        train_idx, val_idx = time_based_split(data, val_ratio=0.2)
        before = build_coarse_feature_frame(data, stats_source=data.iloc[train_idx])

        changed = data.copy()
        changed.loc[val_idx, ["label_ctr", "label_like", "label_collect"]] = 1
        after = build_coarse_feature_frame(
            changed, stats_source=changed.iloc[train_idx]
        )

        np.testing.assert_array_equal(before.to_numpy(), after.to_numpy())

    def test_xgboost_ctr_label_does_not_treat_like_as_click(self):
        """测试点：XGBoost CTR 标签必须保持字面 click 语义，like 不算点击。

        预置：同一用户先 like 后 click 两行；步骤：prepare_coarse_features 提取
        标签；预期：标签为 [0.0, 1.0]。若 like 被隐式并入 CTR 正例会改变线上
        点击率语义。
        """
        from scripts.train_xgboost import prepare_coarse_features

        data = pd.DataFrame(
            [
                {"user_id": 1, "note_id": 10, "event_type": "like", "timestamp": 1},
                {"user_id": 1, "note_id": 11, "event_type": "click", "timestamp": 2},
            ]
        )
        _, labels, _ = prepare_coarse_features(data)
        np.testing.assert_array_equal(labels, np.asarray([0.0, 1.0], dtype=np.float32))

    def test_old_build_feature_frame_compatible(self):
        """测试点：旧版 build_feature_frame 接口应保持 6 特征兼容输出。

        预置：seed=7 的 40 行 smoke 交互；步骤：调用并检查三个返回值；预期：
        特征名 6 个、特征 shape=(40,6)、标签 shape=(40, len(EVENT_LABELS))。
        防止重构悄悄破坏旧消费方。
        """
        with TemporaryDirectory() as tmp:
            df = load_or_create_interactions(
                Path(tmp) / "smoke.csv", min_rows=40, seed=7
            )
            feats, labels, names = build_feature_frame(df)
            self.assertEqual(len(names), 6)
            self.assertEqual(feats.shape, (40, 6))
            self.assertEqual(labels.shape, (40, len(EVENT_LABELS)))

    def test_write_metadata(self):
        """测试点：write_metadata 落盘的 JSON 应包含模型名与制品 schema 版本。

        预置：临时目录与最小元数据参数；步骤：写盘后回读 JSON；预期：
        model_name 与传入一致、artifact_schema_version 等于当前契约常量。
        元数据是制品溯源与加载校验的唯一入口。
        """
        with TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            meta_path = write_metadata(
                output_dir=tmp_path,
                model_name="test_model",
                version="v1",
                dataset_path=tmp_path / "inter.csv",
                feature_names=["f1", "f2"],
                metrics={"auc": 0.8},
                artifact_files=["model.json"],
                config={"seed": 42},
            )
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            self.assertEqual(meta["model_name"], "test_model")
            self.assertEqual(meta["artifact_schema_version"], ARTIFACT_SCHEMA_VERSION)

    def test_build_baseline_artifacts(self):
        """测试点：build_baseline_artifacts 应产出全部基线制品文件。

        预置：4 行覆盖 view/click/like/collect 的交互；步骤：调用构建并检查
        contract 各路径；预期：metadata、ranking_priors、retrieval_items 文件
        全部存在。缺任一文件都会让下游加载流程断裂。
        """
        with TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            interactions = pd.DataFrame(
                [
                    {
                        "user_id": 1,
                        "note_id": 10,
                        "event_type": "view",
                        "timestamp": 1000,
                        "position": 1,
                        "dwell_time": 5,
                        "category_id": 1,
                        "author_id": 100,
                        "device_id": "ios",
                    },
                    {
                        "user_id": 1,
                        "note_id": 11,
                        "event_type": "click",
                        "timestamp": 1001,
                        "position": 2,
                        "dwell_time": 20,
                        "category_id": 2,
                        "author_id": 100,
                        "device_id": "ios",
                    },
                    {
                        "user_id": 2,
                        "note_id": 10,
                        "event_type": "like",
                        "timestamp": 1002,
                        "position": 1,
                        "dwell_time": 30,
                        "category_id": 1,
                        "author_id": 101,
                        "device_id": "android",
                    },
                    {
                        "user_id": 3,
                        "note_id": 10,
                        "event_type": "collect",
                        "timestamp": 1003,
                        "position": 1,
                        "dwell_time": 50,
                        "category_id": 1,
                        "author_id": 101,
                        "device_id": "android",
                    },
                ]
            )
            contract = build_baseline_artifacts(interactions, tmp_path, "test", "v1")
            self.assertTrue(contract.metadata_path.exists())
            self.assertTrue(contract.ranking_priors_path.exists())
            self.assertTrue(contract.retrieval_items_path.exists())

    def test_xgboost_smoke_train(self):
        """测试点：XGBoost smoke 训练应产出有限 AUC 与契约维度的模型/schema。

        预置：seed=42 的 200 行 smoke 数据、5 轮提升；步骤：smoke_test=True
        训练并回读 metadata 与 feature_schema；预期：auc_ctr 有限、模型文件存在、
        feature_dim=COARSE_DIM 且契约版本匹配。锁定训练产物可被线上加载。
        """
        from scripts.train_xgboost import train_baseline_xgboost

        with TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            interactions = load_or_create_interactions(
                tmp_path / "smoke.csv", min_rows=200, seed=42
            )
            meta_path = train_baseline_xgboost(
                interactions,
                tmp_path / "xgb",
                "v1",
                "smoke",
                smoke_test=True,
                num_boost_round=5,
                seed=42,
            )
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            self.assertEqual(meta["model_name"], "baseline_xgboost_coarse")
            self.assertTrue(np.isfinite(meta["metrics"]["auc_ctr"]))
            self.assertTrue((meta_path.parent / "coarse_model.json").exists())
            # schema里维度是50
            schema = json.loads(
                (meta_path.parent / "feature_schema.json").read_text(encoding="utf-8")
            )
            self.assertEqual(schema["feature_dim"], COARSE_DIM)
            self.assertEqual(
                schema["feature_contract_version"], COARSE_CONTRACT_VERSION
            )

    def test_svd_smoke_train(self):
        """测试点：SVD smoke 训练应产出 128 维双向 embedding 与完整 ID 映射。

        预置：seed=42 的 200 行 smoke 数据；步骤：训练后加载 user/note
        embeddings 与 id_mapping.json；预期：两侧 embedding 第二维均为
        EMBEDDING_DIM，映射含正反共四个方向。保证 pgvector 检索可直接消费。
        """
        from scripts.train_svd import train_baseline_svd

        with TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            interactions = load_or_create_interactions(
                tmp_path / "smoke.csv", min_rows=200, seed=42
            )
            meta_path = train_baseline_svd(
                interactions,
                tmp_path / "svd",
                "v1",
                "smoke",
                smoke_test=True,
                embedding_dim=128,
                eval_k=5,
                seed=42,
            )
            self.assertTrue((meta_path.parent / "user_embeddings.npy").exists())
            self.assertTrue((meta_path.parent / "note_embeddings.npy").exists())
            user_emb = np.load(meta_path.parent / "user_embeddings.npy")
            note_emb = np.load(meta_path.parent / "note_embeddings.npy")
            self.assertEqual(user_emb.shape[1], EMBEDDING_DIM)
            self.assertEqual(note_emb.shape[1], EMBEDDING_DIM)
            # id映射有双向
            id_map = json.loads(
                (meta_path.parent / "id_mapping.json").read_text(encoding="utf-8")
            )
            self.assertIn("user_id_to_idx", id_map)
            self.assertIn("note_id_to_idx", id_map)
            self.assertIn("user_idx_to_id", id_map)
            self.assertIn("note_idx_to_id", id_map)

    def test_svd_rejects_non_contract_embedding_dimension(self):
        """测试点：非 128 的 embedding 维度应在训练前被拒绝。

        预置：40 行 smoke 数据与 embedding_dim=64；步骤：调用训练入口；预期：
        抛出消息含"必须为 128"的 ValueError。pgvector 列固定 128 维，任何其他
        维度的制品都无法入库。
        """
        from scripts.train_svd import train_baseline_svd

        with TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            interactions = load_or_create_interactions(
                tmp_path / "smoke.csv", min_rows=40, seed=42
            )
            with self.assertRaisesRegex(ValueError, "必须为 128"):
                train_baseline_svd(
                    interactions,
                    tmp_path / "svd",
                    "v1",
                    "smoke",
                    smoke_test=True,
                    embedding_dim=64,
                    eval_k=5,
                    seed=42,
                )

    def test_two_tower_training_pairs_exclude_unclicked_views(self):
        """测试点：双塔正样本对只能来自明确正反馈，未点击 view 不得成为正例。

        预置：u1 的 view(negative)+click(positive1) 与 u2 的 like(positive2)；
        步骤：encode_interactions 编码后检查正例对与词表；预期：正例对恰 2 条、
        "negative" 不进 note 词表、事件类型集合为 {click, like}。曝光负样本仍
        可参与统计但不构造对角线正例。
        """
        from scripts.train_two_tower import encode_interactions

        interactions = pd.DataFrame(
            [
                {
                    "user_id": "u1",
                    "note_id": "negative",
                    "event_type": "view",
                    "timestamp": 1,
                },
                {
                    "user_id": "u1",
                    "note_id": "positive1",
                    "event_type": "click",
                    "timestamp": 2,
                },
                {
                    "user_id": "u2",
                    "note_id": "positive2",
                    "event_type": "like",
                    "timestamp": 3,
                },
            ]
        )
        encoded = encode_interactions(interactions)

        self.assertEqual(len(encoded["positive_pairs"]), 2)
        self.assertNotIn("negative", encoded["note_to_idx"])
        self.assertEqual(
            set(encoded["positive_pairs"]["event_type"]), {"click", "like"}
        )

    def test_dataset_adapters_count(self):
        """测试点：公开数据集适配器注册表应保持 16 个入口且核心入口在册。

        预置：直接读取 PUBLIC_DATASET_ADAPTERS；步骤：计数并检查三个 Kuai 系列
        键；预期：总数 16 且 (kuairec, matrix-2.0) 等核心入口存在。注册数变化
        必须是显式决策而非意外丢失。
        """
        self.assertEqual(len(PUBLIC_DATASET_ADAPTERS), 16)
        # 历史核心入口仍应保持注册；这里不声称它们通过了真实数据验收。
        self.assertIn(("kuairec", "matrix-2.0"), PUBLIC_DATASET_ADAPTERS)
        self.assertIn(("kuaisar", "seq-1.0"), PUBLIC_DATASET_ADAPTERS)
        self.assertIn(("kuairand", "pure-1.0"), PUBLIC_DATASET_ADAPTERS)


if __name__ == "__main__":
    unittest.main()
