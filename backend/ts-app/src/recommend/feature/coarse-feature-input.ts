/**
 * @file coarse-feature-input.ts
 * @brief 粗排特征输入类型：camelCase 的统计字段集合与默认值来源。
 * @description 定义 build() 接受的输入形状；缺省字段由契约 defaults 回退，populated/defaults 两类 golden case 共同覆盖全量与缺省路径。
 */
/**
 * 粗排特征的规范输入（对应 Java CoarseFeatureInput record）。
 * 字段是原始计数或已经明确归一化的物料值；null 表示使用 coarse-v1 契约默认值。
 * 把数据获取与纯公式分开后，在线 Java 和离线 Python 可以用同一组 golden input 验证逐维数值。
 * 属性名与 feature-contracts/coarse-v1.json 的 golden input 完全一致（snake_case）。
 */
export interface CoarseFeatureInput {
  userId: string | null;
  noteId: string | null;
  categoryId: string | null;
  recallScore: number | null;
  userActivityCount: number | null;
  exposureCount: number | null;
  clickCount: number | null;
  likeCount: number | null;
  collectCount: number | null;
  commentCount: number | null;
  globalCtrPrior: number | null;
  authorExposureCount: number | null;
  authorClickCount: number | null;
  ageHours: number | null;
  userCategoryExposureCount: number | null;
  userCategoryClickCount: number | null;
  imageCountBucket: number | null;
  contentLengthBucket: number | null;
  hourUtc: number | null;
  weekend: boolean | null;
  recentCategorySimilarities: number[] | null;
  tagMatches: number[] | null;
}
