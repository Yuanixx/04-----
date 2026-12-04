/**
 * @file coarse-feature-builder.ts
 * @brief 粗排特征构建器：把用户/笔记统计编码为契约规定的 50 维 float32 向量。
 * @description coarse-v1 契约的 TS 在线实现：召回分归一、统计桶、贝叶斯平滑率与 stableHash 身份交叉哈希。输出必须与 Java 训练侧逐维一致（golden cases 锁定），任何公式或顺序变化都会破坏模型输入对齐。stableHash 值域 [0,1)、modulo 必须为正。
 */
﻿import { createHash } from "node:crypto";
import {
  BAYES_PRIOR_COUNT,
  COARSE_DIM,
  DEFAULT_COLLECT_PRIOR,
  DEFAULT_COMMENT_PRIOR,
  DEFAULT_CTR_PRIOR,
  DEFAULT_HOUR_UTC,
  DEFAULT_LIKE_PRIOR,
  DEFAULT_MATERIAL_BUCKET,
  DEFAULT_RECALL_SCORE,
  DEFAULT_RECENT_CATEGORY_SIMILARITY,
  DEFAULT_TAG_MATCH,
  FRESHNESS_DECAY_HOURS,
} from "./feature-definition";
import type { CoarseFeatureInput } from "./coarse-feature-input";

// 各计数的 log1p 归一化分母：取值达到封顶后特征饱和为 1，抑制长尾大数对模型的支配。
const LOG1P_1000 = Math.log1p(1000.0);
const LOG1P_100 = Math.log1p(100.0);
const LOG1P_50 = Math.log1p(50.0);
const LOG1P_20 = Math.log1p(20.0);
const LOG1P_10000 = Math.log1p(10000.0);

/** 全 null 输入模板：对应完全冷启动请求，build 内部逐字段回退契约默认值。 */
const EMPTY_INPUT: CoarseFeatureInput = {
  userId: null,
  noteId: null,
  categoryId: null,
  recallScore: null,
  userActivityCount: null,
  exposureCount: null,
  clickCount: null,
  likeCount: null,
  collectCount: null,
  commentCount: null,
  globalCtrPrior: null,
  authorExposureCount: null,
  authorClickCount: null,
  ageHours: null,
  userCategoryExposureCount: null,
  userCategoryClickCount: null,
  imageCountBucket: null,
  contentLengthBucket: null,
  hourUtc: null,
  weekend: null,
  recentCategorySimilarities: null,
  tagMatches: null,
};

/**
 * {@code coarse-v1} 的纯特征构造器，位于召回候选进入粗排模型之前。
 * 输入只含已读取的原始统计，不访问 Redis 或 PostgreSQL；输出固定 50 维，
 * 包含对数归一化、贝叶斯平滑、时间新鲜度、序列匹配与 MD5 稳定交叉哈希。
 * 相同输入始终产生相同数组（与 Java 实现逐字节一致，跨语言确定性由 parity 测试锁定）。
 */
export class CoarseFeatureBuilder {
  /**
   * 按契约顺序生成 50 维向量：0-23 为统计和上下文，24-33 为定长序列/标签槽位，34-49 为 MD5 身份交叉哈希。
   * null、负计数和越界桶分别按默认值、零和 [0,1] 处理。
   */
  static build(input: CoarseFeatureInput | null): Float32Array {
    // null 输入整体替换为空模板，后续由 orDefault/nonNegative 统一兜底。
    const in_ = input ?? EMPTY_INPUT;
    // 身份字段先归一为字符串，作为 MD5 交叉哈希的键成分。
    const userId = text(in_.userId);
    const noteId = text(in_.noteId);
    const categoryId = text(in_.categoryId);
    // 行为计数统一钳非负，防御上游脏数据破坏比率特征。
    const exposure = nonNegative(in_.exposureCount);
    const click = nonNegative(in_.clickCount);
    const like = nonNegative(in_.likeCount);
    const collect = nonNegative(in_.collectCount);
    const comment = nonNegative(in_.commentCount);
    // 用户全局 CTR 先验：缺失时回退训练集均值近似（契约常量）。
    const globalCtr = orDefault(in_.globalCtrPrior, DEFAULT_CTR_PRIOR);

    const featureVector = new Float32Array(COARSE_DIM);
    // 维度 0：召回分原样进入模型，让粗排感知候选的来源通道置信度。
    featureVector[0] = asFloat(
      orDefault(in_.recallScore, DEFAULT_RECALL_SCORE),
    );
    // 维度 1：用户身份哈希（模 1000 映射 [0,1)），低基数身份指纹替代 one-hot。
    featureVector[1] = asFloat(CoarseFeatureBuilder.stableHash(1000, userId));
    // 维度 2：用户活跃度 log1p 归一并 clamp 到 1，高活跃用户饱和不再加权。
    featureVector[2] = asFloat(
      Math.min(
        Math.log1p(nonNegative(in_.userActivityCount)) / LOG1P_1000,
        1.0,
      ),
    );
    // 维度 3-7：五类行为计数按业务量级选不同封顶做 log1p 归一化
    // （曝光 1000 / 点击 100 / 赞 50 / 藏评各 20），压缩长尾且保留相对差异。
    featureVector[3] = asFloat(Math.log1p(exposure) / LOG1P_1000);
    featureVector[4] = asFloat(Math.log1p(click) / LOG1P_100);
    featureVector[5] = asFloat(Math.log1p(like) / LOG1P_50);
    featureVector[6] = asFloat(Math.log1p(collect) / LOG1P_20);
    featureVector[7] = asFloat(Math.log1p(comment) / LOG1P_20);
    // 维度 8-11：四类转化率做贝叶斯平滑——小样本向先验收缩，
    // 避免新笔记 1 次曝光 1 次点击产生 CTR=1 的虚假高分。
    featureVector[8] = asFloat(bayesSmooth(click, exposure, globalCtr));
    featureVector[9] = asFloat(bayesSmooth(like, exposure, DEFAULT_LIKE_PRIOR));
    featureVector[10] = asFloat(
      bayesSmooth(collect, exposure, DEFAULT_COLLECT_PRIOR),
    );
    featureVector[11] = asFloat(
      bayesSmooth(comment, exposure, DEFAULT_COMMENT_PRIOR),
    );
    // 维度 12：加权互动强度（赞 1 / 藏 2 / 评 3）除以曝光后封顶 1；
    // 分母 max(exposure,1) 同时防除零。
    featureVector[12] = asFloat(
      Math.min(
        (like + collect * 2.0 + comment * 3.0) / Math.max(exposure, 1.0),
        1.0,
      ),
    );
    // 维度 13/14：笔记与类目身份哈希，给模型可学习的记忆项。
    featureVector[13] = asFloat(CoarseFeatureBuilder.stableHash(1000, noteId));
    featureVector[14] = asFloat(
      CoarseFeatureBuilder.stableHash(100, categoryId),
    );

    const authorExposure = nonNegative(in_.authorExposureCount);
    const authorClick = nonNegative(in_.authorClickCount);
    // 维度 15：作者历史曝光量级更大，封顶 10000 后 log1p 归一。
    featureVector[15] = asFloat(
      Math.min(Math.log1p(authorExposure) / LOG1P_10000, 1.0),
    );
    // 维度 16：新鲜度 exp(-age/半衰期)，刚发布≈1，随时间指数衰减。
    featureVector[16] = asFloat(
      Math.exp(-nonNegative(in_.ageHours) / FRESHNESS_DECAY_HOURS),
    );

    // 维度 17：用户对该类目的平滑 CTR；先验借用笔记自身 CTR 形成层级平滑，
    // 该类目无曝光时自然收敛到笔记 CTR。
    const noteCtr = bayesSmooth(click, exposure, globalCtr);
    const userCategoryExposure = nonNegative(in_.userCategoryExposureCount);
    const userCategoryClick = nonNegative(in_.userCategoryClickCount);
    featureVector[17] = asFloat(
      bayesSmooth(userCategoryClick, userCategoryExposure, noteCtr),
    );
    // 维度 18：用户×类目交叉哈希，捕捉"哪类人爱看哪类内容"。
    featureVector[18] = asFloat(
      CoarseFeatureBuilder.stableHash(1000, userId, categoryId),
    );
    // 维度 19/20：材料丰富度桶（图数/文长）上游已归一到 [0,1]，这里仅 clamp 防御越界。
    featureVector[19] = asFloat(
      clamp01(orDefault(in_.imageCountBucket, DEFAULT_MATERIAL_BUCKET)),
    );
    featureVector[20] = asFloat(
      clamp01(orDefault(in_.contentLengthBucket, DEFAULT_MATERIAL_BUCKET)),
    );

    // 维度 21/22：时段上下文——小时归一到 [0,1]、周末 0/1；非法小时钳到 0-23。
    const hour =
      in_.hourUtc == null
        ? DEFAULT_HOUR_UTC
        : Math.max(0, Math.min(23, in_.hourUtc));
    featureVector[21] = asFloat(hour / 23.0);
    featureVector[22] = in_.weekend === true ? 1.0 : 0.0;
    // 维度 23：作者平滑 CTR；作者从无曝光时直接用全局先验，避免 0/0 未定义。
    featureVector[23] = asFloat(
      authorExposure > 0.0
        ? bayesSmooth(authorClick, authorExposure, globalCtr)
        : globalCtr,
    );

    // 维度 24-28：最近 5 个行为类目与当前类目的相似度槽位，缺失补契约默认值。
    fillList(
      featureVector,
      24,
      in_.recentCategorySimilarities,
      DEFAULT_RECENT_CATEGORY_SIMILARITY,
    );
    // 维度 29-33：标签匹配度复制到 5 个定长槽位，与序列特征对齐方便模型共享结构。
    fillList(featureVector, 29, in_.tagMatches, DEFAULT_TAG_MATCH);
    // 维度 34-49：16 个用户×笔记×类目×槽位号的 MD5 交叉哈希，
    // 相当于可学习的个性化记忆位，跨语言确定性由 parity 测试锁定。
    for (let i = 0; i < 16; i++) {
      featureVector[34 + i] = asFloat(
        CoarseFeatureBuilder.stableHash(
          10000,
          userId,
          noteId,
          categoryId,
          String(i),
        ),
      );
    }
    return featureVector;
  }

  /**
   * 将 UTF-8 拼接键做 MD5，并把前 64 位按无符号大端序整数对 modulo 取余映射到 [0,1)。
   * 该定义避免 JVM hashCode 差异，保证 Java/TypeScript 跨语言确定性。
   */
  static stableHash(modulo: number, ...parts: string[]): number {
    if (modulo <= 0) throw new Error("modulo must be positive");
    // 取模后归一到 [0,1)；
    return CoarseFeatureBuilder.stableBucket(modulo, ...parts) / modulo;
  }

  /**
   * 稳定桶下标：同一 MD5 前 64 位整数对 buckets 取余，返回 [0,buckets)。
   * 直接用整数取模而不是 (hash/buckets)*buckets，避免浮点折算导致边界桶偶发偏移。
   */
  static stableBucket(buckets: number, ...parts: string[]): number {
    if (buckets <= 0) throw new Error("buckets must be positive");
    // "|" 分隔防拼接歧义（"ab"+"c" 与 "a"+"bc" 产生不同哈希键）。
    const key = parts.join("|");
    const digest = createHash("md5").update(key, "utf8").digest();
    // BigInt 读取前 64 位避免 Number 精度丢失。
    return Number(digest.readBigUInt64BE(0) % BigInt(buckets));
  }
}

function fillList(
  target: Float32Array,
  offset: number,
  values: number[] | null,
  defaultValue: number,
): void {
  // 固定写满 5 个槽位：入参不足或为 null 的位置补默认值，并 clamp 到 [0,1]。
  for (let i = 0; i < 5; i++) {
    const raw = values != null && i < values.length ? values[i] : null;
    target[offset + i] = asFloat(clamp01(orDefault(raw, defaultValue)));
  }
}

function bayesSmooth(
  positive: number,
  total: number,
  priorMean: number,
): number {
  // (正样本 + C·先验均值) / (总量 + C)：等效给先验添加 C 次伪计数，
  // 样本越少结果越贴近先验，样本充足时收敛到真实比率。
  return (
    (positive + BAYES_PRIOR_COUNT * priorMean) / (total + BAYES_PRIOR_COUNT)
  );
}

/** 缺失判定覆盖 null/undefined/NaN/Infinity 四类，全部视为无效回退默认值。 */
function orDefault(
  value: number | null | undefined,
  defaultValue: number,
): number {
  return value == null || !Number.isFinite(value) ? defaultValue : value;
}

/** 先兜底再钳非负：负计数视为脏数据清零。 */
function nonNegative(value: number | null | undefined): number {
  return Math.max(orDefault(value, 0.0), 0.0);
}

function clamp01(value: number): number {
  return Math.max(0.0, Math.min(1.0, value));
}

function text(value: string | null | undefined): string {
  return value == null ? "" : value;
}

/** 对应 Java 的 (float) 强转：IEEE754 float32 舍入。 */
function asFloat(value: number): number {
  return Math.fround(value);
}
