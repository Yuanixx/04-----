/**
 * @file fine-feature-builder.ts
 * @brief 精排特征构建器：50 维粗排前缀透传 + 450 维身份交叉哈希扩展 = 500 维。
 * @description fine-hash-v1 契约的 TS 实现：前缀原样透传不重算，扩展段按 (userId, noteId, prefix, index) stableHash 填充且与 Java 期望逐位相等（fround 对齐 float32）。输入维度不符快速失败，防止静默产出与训练 schema 错位的特征。
 */
import { COARSE_DIM, FINE_DIM, FINE_FEATURE_NAMES } from "./feature-definition";
import { CoarseFeatureBuilder } from "./coarse-feature-builder";

/**
 * {@code fine-hash-v1} 精排特征扩展器（对应 Java FineFeatureBuilder）。
 * 它承接严格 50 维的粗排向量，复制为 500 维前缀，再填充 450 维用户、笔记与特征名的稳定身份交叉哈希。
 * 本类无外部依赖和副作用，相同 UTF-8 输入可与离线构造器逐维复现；维度不符立即拒绝。
 */
export class FineFeatureBuilder {
  /** 输入恰好 50 维粗排特征并返回新建的 500 维数组；不会修改调用方的粗排数组。 */
  static build(
    coarseFeatures: Float32Array | null,
    userId: string | null,
    noteId: string | null,
  ): Float32Array {
    if (coarseFeatures == null || coarseFeatures.length !== COARSE_DIM) {
      throw new Error(
        "coarse features must contain exactly " + COARSE_DIM + " values",
      );
    }
    const fine = new Float32Array(FINE_DIM);
    fine.set(coarseFeatures);
    FineFeatureBuilder.fillIdentityExtension(fine, userId, noteId);
    return fine;
  }

  /**
   * 原地填充目标数组的 50-499 槽位。null 身份按空串参与 MD5 稳定哈希，模 10000 后映射到 [0,1)；
   * 前 50 维保持不变，目标不是 500 维时抛出参数异常。
   */
  static fillIdentityExtension(
    target: Float32Array | null,
    userId: string | null,
    noteId: string | null,
  ): void {
    if (target == null || target.length !== FINE_DIM) {
      throw new Error(
        "fine features must contain exactly " + FINE_DIM + " values",
      );
    }
    const stableUserId = userId == null ? "" : userId;
    const stableNoteId = noteId == null ? "" : noteId;
    for (let index = COARSE_DIM; index < FINE_DIM; index++) {
      const featureName = FINE_FEATURE_NAMES[index];
      // index < FINE_DIM 由循环条件保证，守卫仅为满足 noUncheckedIndexedAccess。
      if (featureName == null) {
        continue;
      }
      target[index] = Math.fround(
        CoarseFeatureBuilder.stableHash(
          10000,
          stableUserId,
          stableNoteId,
          featureName,
        ),
      );
    }
  }
}
