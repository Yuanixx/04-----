/**
 * @file feature-definition.ts
 * @brief 特征契约常量：维度、版本号与 coarse/fine 两组特征名序列。
 * @description COARSE_DIM=50/FINE_DIM=500/EMBEDDING_DIM=128 与契约 JSON 同源；名称数组顺序即向量语义，被 parity 测试逐项锁定。修改任一常量必须同步 feature-contracts/*.json 与训练侧。
 */
/**
 * 在线特征的维度、名称和版本定义（对应 Java FeatureDefinition）。
 * Python 离线构造器与模型 schema 必须引用同一版本化契约；名称、顺序或公式发生变化时需要发布新契约并重新训练制品。
 */

/** {@code coarse-v1} 在线向量维度。 */
export const COARSE_DIM = 50;

/** 粗排特征契约版本，固定 50 维名称、顺序和公式。机器可读契约位于 feature-contracts/coarse-v1.json。 */
export const COARSE_CONTRACT_VERSION = "coarse-v1";

/** {@code fine-hash-v1} 在线向量维度。 */
export const FINE_DIM = 500;

/** 精排基线契约：前50维 coarse-v1，后450维是跨语言稳定的身份交叉哈希。 */
export const FINE_CONTRACT_VERSION = "fine-hash-v1";

/** 笔记向量维度，与数据库中的 {@code VECTOR(128)} 列契约一致。 */
export const EMBEDDING_DIM = 128;

/**
 * 粗排 50 维特征名称，顺序与 {@code coarse-v1.json} 一致。
 * 0-23 是统计/上下文，24-33 是序列与标签匹配，34-49 是统一 MD5 交叉哈希。
 */
export const COARSE_FEATURE_NAMES: readonly string[] = [
  "recall_score", // 0: 召回通道给的归一化分数
  "user_id_bucket", // 1: userId稳定哈希到0~1
  "user_activity_bucket", // 2: 用户近7天行为数对数归一
  "log_exposure_count", // 3: log1p(曝光)/log1p(1000)
  "log_click_count", // 4: log1p(点击)/log1p(100)
  "log_like_count", // 5: log1p(点赞)/log1p(50)
  "log_collect_count", // 6: log1p(收藏)/log1p(20)
  "log_comment_count", // 7: log1p(评论)/log1p(20)
  "smoothed_ctr", // 8: 贝叶斯平滑后的点击率
  "smoothed_like_rate", // 9: 曝光到点赞的转化率（平滑）
  "smoothed_collect_rate", // 10: 曝光到收藏的转化率（平滑）
  "smoothed_comment_rate", // 11: 曝光到评论的转化率（平滑）
  "engagement_rate", // 12: 加权互动率（赞+2*藏+3*评）/曝光
  "note_id_bucket", // 13: noteId稳定哈希
  "category_id_bucket", // 14: 类目ID哈希
  "author_level_bucket", // 15: 作者累计曝光量对数分桶
  "freshness_score", // 16: 笔记新鲜度，168h指数衰减尺度
  "user_category_ctr", // 17: 用户对该类目的历史CTR
  "user_category_bucket", // 18: 用户×类目交叉哈希
  "image_count_bucket", // 19: 笔记图片数归一
  "content_length_bucket", // 20: 正文长度归一
  "hour_of_day", // 21: UTC 小时/23，范围 [0,1]
  "is_weekend", // 22: 周末是1工作日0
  "author_avg_ctr", // 23: 作者历史平均CTR
  "recent_cat_sim_0", // 24: 最近5个行为类目相似度0
  "recent_cat_sim_1", // 25: 最近5个行为类目相似度1
  "recent_cat_sim_2", // 26: 最近5个行为类目相似度2
  "recent_cat_sim_3", // 27: 最近5个行为类目相似度3
  "recent_cat_sim_4", // 28: 最近5个行为类目相似度4
  "tag_match_0", // 29: 用户标签和笔记标签匹配度0
  "tag_match_1", // 30: 用户标签和笔记标签匹配度1
  "tag_match_2", // 31: 用户标签和笔记标签匹配度2
  "tag_match_3", // 32: 用户标签和笔记标签匹配度3
  "tag_match_4", // 33: 用户标签和笔记标签匹配度4
  "cross_hash_0", // 34: MD5(user|note|category|0)
  "cross_hash_1", // 35
  "cross_hash_2", // 36
  "cross_hash_3", // 37
  "cross_hash_4", // 38
  "cross_hash_5", // 39
  "cross_hash_6", // 40
  "cross_hash_7", // 41
  "cross_hash_8", // 42
  "cross_hash_9", // 43
  "cross_hash_10", // 44
  "cross_hash_11", // 45
  "cross_hash_12", // 46
  "cross_hash_13", // 47
  "cross_hash_14", // 48
  "cross_hash_15", // 49
];

/**
 * 精排500维特征名称，前50维和粗排完全一致，后450维保留六个命名空间，
 * 但 fine-hash-v1 的值统一为 MD5(userId|noteId|featureName) 的稳定身份交叉基线。
 * 真实画像、内容 embedding、序列和多窗口统计必须通过新契约发布并重训，不能在同一版本内替换公式。
 */
export const FINE_FEATURE_NAMES: readonly string[] = buildFineFeatureNames();

function buildFineFeatureNames(): string[] {
  const names: string[] = [...COARSE_FEATURE_NAMES];
  // 50-99：用户画像命名空间50维
  for (let i = 0; i < 50; i++) names.push("user_profile_" + i);
  // 100-199：笔记内容命名空间100维
  for (let i = 0; i < 100; i++) names.push("note_content_" + i);
  // 200-299：用户×笔记交叉命名空间100维
  for (let i = 0; i < 100; i++) names.push("cross_feature_" + i);
  // 300-399：用户行为序列命名空间100维
  for (let i = 0; i < 100; i++) names.push("behavior_seq_" + i);
  // 400-449：上下文命名空间50维
  for (let i = 0; i < 50; i++) names.push("context_feature_" + i);
  // 450-499：统计交叉命名空间50维
  for (let i = 0; i < 50; i++) names.push("stat_combo_" + i);
  return names;
}

/** 贝叶斯平滑的等效先验样本数。 */
export const BAYES_PRIOR_COUNT = 10.0;

/** 缺少可用统计时的 CTR 先验。 */
export const DEFAULT_CTR_PRIOR = 0.08;

/** 全局点赞率先验 */
export const DEFAULT_LIKE_PRIOR = 0.02;

/** 全局收藏率先验 */
export const DEFAULT_COLLECT_PRIOR = 0.01;

/** 全局评论率先验 */
export const DEFAULT_COMMENT_PRIOR = 0.005;

/** 新鲜度指数衰减尺度，单位为小时。 */
export const FRESHNESS_DECAY_HOURS = 168.0;

export const DEFAULT_RECALL_SCORE = 0.5;
export const DEFAULT_RECENT_CATEGORY_SIMILARITY = 0.5;
export const DEFAULT_TAG_MATCH = 0.0;
export const DEFAULT_MATERIAL_BUCKET = 0.5;
export const DEFAULT_HOUR_UTC = 12;
