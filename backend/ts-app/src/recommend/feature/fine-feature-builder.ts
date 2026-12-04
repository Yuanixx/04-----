/**
 * @file fine-feature-builder.ts
 * @brief 精排特征构建器：50 维 coarse-v1 前缀 + 450 维 fine-v2 真实画像/内容/交叉/序列/上下文/统计扩展。
 * @description fine-v2 契约的 TS 实现。扩展段由在线快照（用户统计、兴趣标签、笔记属性与统计、作者统计、
 * 最近行为类目、UTC 时间）直接计算：对数归一、贝叶斯平滑、标签/类目身份桶与位置权重，全部落在 [0,1]。
 * 与离线 {@code baseline_data.build_fine_extension} 逐维同构，跨端 float32 一致性由 golden 契约测试锁定。
 */

import { COARSE_DIM, FINE_DIM } from "./feature-definition";
import { EMPTY_FINE_INPUT, type FineFeatureInput } from "./fine-feature-input";
import { CoarseFeatureBuilder } from "./coarse-feature-builder";

/** 贝叶斯平滑的等效先验样本数，与 coarse-v1 保持一致。 */
const BAYES_PRIOR_COUNT = 10.0;
/** 标签/统计计数桶的封顶计数：单桶出现 3 次即饱和，防止高频标签支配整块。 */
const BUCKET_SATURATION = 3.0;
/** 行为序列位置权重衰减步长：第 k 个最近类目权重 1-0.2k，截断到 [0,1]。 */
const RECENCY_STEP = 0.2;
/** 衰减计数桶的逐位衰减系数（重复相乘，避免幂函数跨端尾差）。 */
const DECAY_FACTOR = 0.8;

/**
 * {@code fine-v2} 500 维精排特征构造器。
 * 输入为已在在线/离线两侧对齐的快照结构；纯函数、无 I/O，相同快照产生相同 float32 向量。
 */
export class FineFeatureBuilder {
  /** 复制 50 维粗排前缀并填充 450 维扩展，返回新的 500 维数组；不修改调用方输入。 */
  static build(
    coarseFeatures: Float32Array | null,
    input: FineFeatureInput | null,
  ): Float32Array {
    if (coarseFeatures == null || coarseFeatures.length !== COARSE_DIM) {
      throw new Error(
        "coarse features must contain exactly " + COARSE_DIM + " values",
      );
    }
    const fine = new Float32Array(FINE_DIM);
    fine.set(coarseFeatures);
    FineFeatureBuilder.fillExtension(fine, input);
    return fine;
  }

  /**
   * 原地填充 [50,500) 的 450 维扩展；前 50 维保持不变。
   * 目标不是 500 维或输入为 null 全部字段时仍产出完整扩展（null 按全冷启动处理）。
   */
  static fillExtension(
    target: Float32Array | null,
    input: FineFeatureInput | null,
  ): void {
    if (target == null || target.length !== FINE_DIM) {
      throw new Error(
        "fine features must contain exactly " + FINE_DIM + " values",
      );
    }
    const snapshot = input ?? EMPTY_FINE_INPUT;
    const userId = text(snapshot.userId);
    const noteId = text(snapshot.noteId);
    const userTags = distinctStrings(snapshot.userTags);
    const noteTags = distinctStrings(snapshot.note?.tags);
    // 行为序列保留重复与顺序（同一类目连续出现是有效信号），只丢空串。
    const recent = nonEmptyStrings(snapshot.recentCategories);
    const category = text(snapshot.note?.categoryId);
    const author = text(snapshot.note?.authorId);

    const uExposure = nonNegative(snapshot.user?.exposure);
    const uClick = nonNegative(snapshot.user?.click);
    const uLike = nonNegative(snapshot.user?.like);
    const uCollect = nonNegative(snapshot.user?.collect);
    const uComment = nonNegative(snapshot.user?.comment);
    const uActivity = nonNegative(snapshot.user?.activityCount);

    const nExposure = nonNegative(snapshot.note?.exposure);
    const nClick = nonNegative(snapshot.note?.click);
    const nLike = nonNegative(snapshot.note?.like);
    const nCollect = nonNegative(snapshot.note?.collect);
    const nComment = nonNegative(snapshot.note?.comment);
    const nContent = nonNegative(snapshot.note?.contentLength);
    const nImages = nonNegative(snapshot.note?.imageCount);
    const nAge = nonNegative(snapshot.note?.ageHours);
    const nAuthorExposure = nonNegative(snapshot.note?.authorExposure);
    const nAuthorClick = nonNegative(snapshot.note?.authorClick);

    const ucExposure = nonNegative(snapshot.userCategory?.exposure);
    const ucClick = nonNegative(snapshot.userCategory?.click);

    // 复用的平滑比率：多处特征共享，避免同式重算出现精度分歧。
    const uCtr = bayes(uClick, uExposure, 0.08);
    const uLikeRate = bayes(uLike, uExposure, 0.02);
    const uCollectRate = bayes(uCollect, uExposure, 0.01);
    const uCommentRate = bayes(uComment, uExposure, 0.005);
    const uEngagement = Math.min(
      (uLike + 2.0 * uCollect + 3.0 * uComment) / Math.max(uExposure, 1.0),
      1.0,
    );
    const uConfidence = uExposure / (uExposure + 50.0);

    const nCtr = bayes(nClick, nExposure, 0.08);
    const nLikeRate = bayes(nLike, nExposure, 0.02);
    const nCollectRate = bayes(nCollect, nExposure, 0.01);
    const nCommentRate = bayes(nComment, nExposure, 0.005);
    const nEngagement = Math.min(
      (nLike + 2.0 * nCollect + 3.0 * nComment) / Math.max(nExposure, 1.0),
      1.0,
    );
    const nConfidence = nExposure / (nExposure + 50.0);

    // --- A 用户画像 50 维：[0,50) ---
    const a = COARSE_DIM;
    target[a + 0] = logNorm(uExposure, 1000.0);
    target[a + 1] = logNorm(uClick, 100.0);
    target[a + 2] = logNorm(uLike, 50.0);
    target[a + 3] = logNorm(uCollect, 20.0);
    target[a + 4] = logNorm(uComment, 20.0);
    target[a + 5] = logNorm(uActivity, 1000.0);
    target[a + 6] = uCtr;
    target[a + 7] = uLikeRate;
    target[a + 8] = uCollectRate;
    target[a + 9] = uCommentRate;
    target[a + 10] = uEngagement;
    target[a + 11] = uConfidence;
    target[a + 12] = clamp01(uClick / Math.max(uExposure, 1.0));
    target[a + 13] = clamp01(uLike / Math.max(uClick, 1.0));
    target[a + 14] = clamp01(userTags.length / 10.0);
    target[a + 15] = uExposure > 0.0 ? 1.0 : 0.0;
    target[a + 16] = uLike > 0.0 ? 1.0 : 0.0;
    target[a + 17] = clamp01(uCollect / Math.max(uLike, 1.0));
    writeBlock(target, a + 18, counterBuckets(userTags, 32));

    // --- B 笔记内容 100 维：[50,150) ---
    const b = COARSE_DIM + 50;
    target[b + 0] = logNorm(nImages, 10.0);
    target[b + 1] = clamp01(nImages / 10.0);
    target[b + 2] = clamp01(nContent / 2000.0);
    target[b + 3] = logNorm(nContent, 2000.0);
    target[b + 4] = nContent > 0.0 ? 1.0 : 0.0;
    target[b + 5] = clamp01(noteTags.length / 10.0);
    target[b + 6] = logNorm(nExposure, 1000.0);
    target[b + 7] = logNorm(nClick, 100.0);
    target[b + 8] = logNorm(nLike, 50.0);
    target[b + 9] = logNorm(nCollect, 20.0);
    target[b + 10] = logNorm(nComment, 20.0);
    target[b + 11] = nCtr;
    target[b + 12] = nLikeRate;
    target[b + 13] = nCollectRate;
    target[b + 14] = nCommentRate;
    target[b + 15] = nEngagement;
    target[b + 16] = nConfidence;
    target[b + 17] = clamp01(nClick / Math.max(nExposure, 1.0));
    target[b + 18] = Math.exp(-nAge / 168.0);
    target[b + 19] = clamp01(nAge / 720.0);
    target[b + 20] = logNorm(nAuthorExposure, 10000.0);
    target[b + 21] = nAuthorExposure / (nAuthorExposure + 50.0);
    target[b + 22] = bayes(nAuthorClick, nAuthorExposure, 0.08);
    target[b + 23] = nAuthorExposure > 0.0 ? 1.0 : 0.0;
    target[b + 24] = nImages > 0.0 ? 1.0 : 0.0;
    target[b + 25] = noteTags.length > 0 ? 1.0 : 0.0;
    target[b + 26] = clamp01(nCollect / Math.max(nLike, 1.0));
    target[b + 27] = clamp01(nComment / Math.max(nCollect, 1.0));
    target[b + 28] = nExposure >= 100.0 ? 1.0 : 0.0;
    target[b + 29] = nExposure >= 1000.0 ? 1.0 : 0.0;
    target[b + 30] = clamp01(nAuthorClick / Math.max(nAuthorExposure, 1.0));
    target[b + 31] = author !== "" ? 1.0 : 0.0;
    target[b + 32] = category !== "" ? 1.0 : 0.0;
    target[b + 33] = Math.exp(-nAge / 24.0);
    writeBlock(target, b + 34, oneHot(category, 16));
    writeBlock(target, b + 50, counterBuckets(noteTags, 16));
    writeBlock(target, b + 66, oneHot(author, 16));
    writeBlock(
      target,
      b + 82,
      counterBuckets(
        noteTags.map((tag) => category + "|" + tag),
        18,
      ),
    );

    // --- C 用户×笔记交叉 100 维：[150,250) ---
    const c = COARSE_DIM + 150;
    const userTagSet = new Set(userTags);
    const shared = noteTags.filter((tag) => userTagSet.has(tag));
    const union = [...new Set([...userTags, ...noteTags])];
    const ucCtrPrior = bayes(ucClick, ucExposure, nCtr);
    const ucCtrUser = bayes(ucClick, ucExposure, uCtr);
    target[c + 0] = clamp01(shared.length / Math.max(noteTags.length, 1));
    target[c + 1] = clamp01(shared.length / Math.max(union.length, 1));
    target[c + 2] = shared.length > 0 ? 1.0 : 0.0;
    target[c + 3] =
      recent.length > 0 && category !== "" && recent[0] === category ? 1.0 : 0.0;
    target[c + 4] = category !== "" && recent.includes(category) ? 1.0 : 0.0;
    target[c + 5] = ucCtrPrior;
    target[c + 6] = logNorm(ucExposure, 100.0);
    target[c + 7] = ucCtrUser;
    target[c + 8] = clamp01(0.5 + (ucCtrUser - uCtr) / 2.0);
    target[c + 9] = clamp01(uConfidence * nConfidence);
    target[c + 10] =
      userTags.length > 0 && noteTags.length > 0 ? 1.0 : 0.0;
    target[c + 11] = clamp01(uCtr - ucCtrUser + 0.5);
    target[c + 12] = clamp01(ucCtrUser - uCtr + 0.5);
    target[c + 13] = clamp01(ucExposure / (ucExposure + 10.0));
    target[c + 14] = ucExposure > 0.0 ? 1.0 : 0.0;
    target[c + 15] = clamp01(ucCtrPrior - uCtr + 0.5);
    writeBlock(
      target,
      c + 16,
      counterBuckets(
        noteTags.map((tag) => userId + "|" + tag),
        16,
      ),
    );
    writeBlock(
      target,
      c + 32,
      counterBuckets(
        userTags.map((tag) => tag + "|" + category),
        16,
      ),
    );
    writeBlock(target, c + 48, oneHot(userId + "|" + author, 16));
    writeBlock(target, c + 64, oneHot(userId + "|" + category, 16));
    writeBlock(
      target,
      c + 80,
      counterBuckets(
        recent.map((cat) => cat + "|" + category),
        20,
      ),
    );

    // --- D 行为序列 100 维：[250,350) ---
    const d = COARSE_DIM + 250;
    for (let k = 0; k < 5; k++) {
      target[d + k] = k < recent.length ? 1.0 : 0.0;
    }
    writeBlock(target, d + 5, counterBuckets(recent, 30));
    for (let k = 0; k < 5; k++) {
      const slot = recent[k];
      if (slot == null) continue;
      // 位置权重 1-0.2k：越近的行为类目权重越高，命中桶写入该权重。
      const weight = clamp01(1.0 - RECENCY_STEP * k);
      target[d + 35 + 4 * k + bucketIndex(slot, 4)] = weight;
    }
    for (let k = 0; k < 5; k++) {
      target[d + 55 + k] =
        recent[k] != null && recent[k] === category ? 1.0 : 0.0;
    }
    const transitions: string[] = [];
    for (let k = 0; k + 1 < recent.length; k++) {
      transitions.push(recent[k] + "|" + recent[k + 1]);
    }
    writeBlock(target, d + 60, counterBuckets(transitions, 10));
    writeBlock(
      target,
      d + 70,
      counterBuckets(
        recent.map((cat, index) => String(index) + "|" + cat),
        15,
      ),
    );
    writeDecayedCounts(target, d + 85, recent, 15);

    // --- E 上下文 50 维：[350,400) ---
    const e = COARSE_DIM + 350;
    const ts = Math.trunc(numberOrZero(snapshot.timestampSeconds));
    let hour = 12;
    let minute = 0;
    let second = 0;
    let weekday = 0;
    let weekend = false;
    if (ts > 0) {
      const moment = new Date(ts * 1000);
      hour = moment.getUTCHours();
      minute = moment.getUTCMinutes();
      second = moment.getUTCSeconds();
      // 与离线一致：0=周一 … 6=周日；Date#getUTCDay 的 0=周日需要平移。
      weekday = (moment.getUTCDay() + 6) % 7;
      weekend = weekday >= 5;
    }
    target[e + 0] = hour / 23.0;
    target[e + 1] = weekend ? 1.0 : 0.0;
    writeBlock(target, e + 2, oneHot(String(weekday), 7));
    writeBlock(target, e + 9, oneHot(String(Math.floor(hour / 4)), 6));
    target[e + 15] = hour < 6 || hour >= 22 ? 1.0 : 0.0;
    target[e + 16] = hour >= 9 && hour < 18 ? 1.0 : 0.0;
    target[e + 17] = logNorm(hour, 24.0);
    target[e + 18] = logNorm(weekday, 7.0);
    target[e + 19] = clamp01((hour * 3600 + minute * 60 + second) / 86400.0);
    target[e + 20] = ts > 0 ? 1.0 : 0.0;
    writeBlock(target, e + 21, oneHot("h" + hour + "|c" + category, 16));
    writeBlock(
      target,
      e + 37,
      counterBuckets(["w" + weekday + "|h" + hour], 13),
    );

    // --- F 统计组合 50 维：[400,450) ---
    const f = COARSE_DIM + 400;
    const fUserCtr = bayes(uClick, uExposure, 0.08);
    const fNoteCtr = bayes(nClick, nExposure, 0.08);
    const fUserLike = bayes(uLike, uExposure, 0.02);
    const fNoteLike = bayes(nLike, nExposure, 0.02);
    const fUserCollect = bayes(uCollect, uExposure, 0.01);
    const fNoteCollect = bayes(nCollect, nExposure, 0.01);
    const fUserComment = bayes(uComment, uExposure, 0.005);
    const fNoteComment = bayes(nComment, nExposure, 0.005);
    target[f + 0] = logNorm(uExposure, 1000.0);
    target[f + 1] = logNorm(nExposure, 1000.0);
    target[f + 2] = logNorm(uExposure + nExposure, 2000.0);
    target[f + 3] = fUserCtr;
    target[f + 4] = fNoteCtr;
    target[f + 5] = clamp01(0.5 + (fNoteCtr - fUserCtr) / 2.0);
    target[f + 6] = fUserLike;
    target[f + 7] = fNoteLike;
    target[f + 8] = clamp01(0.5 + (fNoteLike - fUserLike) / 2.0);
    target[f + 9] = fUserCollect;
    target[f + 10] = fNoteCollect;
    target[f + 11] = clamp01(0.5 + (fNoteCollect - fUserCollect) / 2.0);
    target[f + 12] = fUserComment;
    target[f + 13] = fNoteComment;
    target[f + 14] = clamp01(0.5 + (fNoteComment - fUserComment) / 2.0);
    target[f + 15] = uEngagement;
    target[f + 16] = nEngagement;
    target[f + 17] = clamp01(0.5 + (nEngagement - uEngagement) / 2.0);
    target[f + 18] = uConfidence;
    target[f + 19] = nConfidence;
    target[f + 20] = clamp01(uConfidence * nConfidence);
    target[f + 21] = uExposure > 0.0 && nExposure > 0.0 ? 1.0 : 0.0;
    target[f + 22] = uExposure > 0.0 ? 1.0 : 0.0;
    target[f + 23] = nExposure > 0.0 ? 1.0 : 0.0;
    target[f + 24] = clamp01((uExposure + 1.0) / (nExposure + 1.0) / 100.0);
    writeBlock(
      target,
      f + 25,
      counterBuckets(
        [
          "ue" + Math.floor(logNorm(uExposure, 1000.0) * 5.0),
          "ne" + Math.floor(logNorm(nExposure, 1000.0) * 5.0),
          "uc" + Math.floor(fUserCtr * 5.0),
          "nc" + Math.floor(fNoteCtr * 5.0),
        ],
        25,
      ),
    );
  }
}

/** 对数归一：log1p 压缩长尾后按封顶归一，并截断到 [0,1]。 */
function logNorm(value: number, cap: number): number {
  return Math.min(Math.log1p(nonNegative(value)) / Math.log1p(cap), 1.0);
}

/** 贝叶斯平滑：小样本向先验收缩，避免 1 次曝光 1 次点击得到虚假高分。 */
function bayes(positive: number, total: number, prior: number): number {
  const p = nonNegative(positive);
  const t = nonNegative(total);
  return (p + BAYES_PRIOR_COUNT * prior) / (t + BAYES_PRIOR_COUNT);
}

/** 计数桶：每个值落入稳定哈希桶并累计出现次数，单桶封顶饱和。 */
function counterBuckets(values: readonly string[], buckets: number): number[] {
  const counts = new Array<number>(buckets).fill(0);
  for (const value of values) {
    const index = bucketIndex(value, buckets);
    counts[index] = (counts[index] ?? 0) + 1;
  }
  return counts.map((count) =>
    Math.min(count, BUCKET_SATURATION) / BUCKET_SATURATION,
  );
}

/** 身份单热：稳定哈希桶置 1，其余 0，用于类目/作者等低基数枚举。 */
function oneHot(value: string, buckets: number): number[] {
  const out = new Array<number>(buckets).fill(0);
  out[bucketIndex(value, buckets)] = 1.0;
  return out;
}

/** 衰减计数桶：第 k 个类目按 0.8^k 累加（重复相乘避免幂函数尾差），结果截断到 [0,1]。 */
function writeDecayedCounts(
  target: Float32Array,
  offset: number,
  values: readonly string[],
  buckets: number,
): void {
  const acc = new Array<number>(buckets).fill(0);
  let weight = 1.0;
  for (const value of values) {
    const index = bucketIndex(value, buckets);
    acc[index] = (acc[index] ?? 0) + weight;
    weight *= DECAY_FACTOR;
  }
  for (let index = 0; index < buckets; index++) {
    target[offset + index] = clamp01(acc[index] ?? 0.0);
  }
}

/** 稳定桶下标：MD5 前 64 位取模，跨语言与浮点无关。 */
function bucketIndex(value: string, buckets: number): number {
  return CoarseFeatureBuilder.stableBucket(buckets, value);
}

/** 批量写入一个特征块，保持块内顺序与契约名称一致。 */
function writeBlock(
  target: Float32Array,
  offset: number,
  values: readonly number[],
): void {
  for (let index = 0; index < values.length; index++) {
    target[offset + index] = values[index] ?? 0.0;
  }
}

/** 缺失/非有限数统一归零，负计数由 nonNegative 再钳一次。 */
function numberOrZero(value: number | null | undefined): number {
  return value == null || !Number.isFinite(value) ? 0.0 : value;
}

function nonNegative(value: number | null | undefined): number {
  return Math.max(numberOrZero(value), 0.0);
}

function clamp01(value: number): number {
  return value < 0.0 ? 0.0 : value > 1.0 ? 1.0 : value;
}

function text(value: string | null | undefined): string {
  return value == null ? "" : value;
}

/** 保序丢弃空串，用于行为序列这类位置敏感列表。 */
function nonEmptyStrings(values: readonly string[] | null | undefined): string[] {
  if (values == null) return [];
  const result: string[] = [];
  for (const raw of values) {
    const value = text(raw);
    if (value !== "") result.push(value);
  }
  return result;
}

/** 字符串列表去重（保序）并丢弃空串，保证两端桶计数口径一致。 */
function distinctStrings(values: readonly string[] | null | undefined): string[] {
  if (values == null) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const value = text(raw);
    if (value === "" || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}
