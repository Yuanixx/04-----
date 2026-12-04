/**
 * @file experiment-bucket.ts
 * @brief A/B 分桶纯函数：由 (experiment, userId) 的稳定哈希决定变体。
 * @description 管理端在线分桶与推荐链路的实验参数覆盖共用同一实现，避免两处哈希口径漂移；函数无 I/O，便于单测直接覆盖脏配置分支。
 */
import { floorMod, javaStringHashCode } from "../../common/utils/java-hash";

/** 实验配置 Hash 的字段视图：管理端写入的都是字符串。 */
export type ExperimentConfig = Record<string, string>;

/**
 * 按稳定哈希把用户分配到实验变体。
 *
 * <p>规则：`hash = floorMod(hash(experiment + ":" + userId), 10000)`；
 * `hash >= traffic * 100` 的用户不进实验，返回首个变体（默认 control 组）；
 * 命中实验流量的用户按 `hash % variants.length` 取变体。
 *
 * <p>返回首个变体而不是抛错，是为了让"实验未配置/被清空"始终退化为对照组，
 * 不会让脏配置产生随机行为。
 */
export function assignVariant(
  experimentName: string,
  userId: number,
  config: ExperimentConfig | null | undefined,
): string {
  if (config == null || Object.keys(config).length === 0) {
    return "control";
  }
  const variantsCsv = String(config.variants ?? "control");
  const variants = variantsCsv.split(",");
  const firstVariant = variants[0];
  // 上方 split 至少返回一个元素，守卫仅为满足 noUncheckedIndexedAccess。
  if (firstVariant == null) {
    return "control";
  }
  // traffic 是外部可写配置：Number() 对非数字不抛错而是产生 NaN，NaN 比较会让
  // hash >= NaN 恒为假、所有用户绕过 control 门；非有限值时按默认 100 处理。
  const rawTraffic = Number(String(config.traffic ?? "100"));
  const traffic = Number.isFinite(rawTraffic) ? rawTraffic : 100;
  const hash = floorMod(javaStringHashCode(experimentName + ":" + userId), 10000);
  if (hash >= traffic * 100) {
    return firstVariant;
  }
  const variant = variants[floorMod(hash, variants.length)];
  // floorMod 结果恒在 [0, variants.length)，守卫仅为满足 noUncheckedIndexedAccess。
  if (variant == null) {
    return "control";
  }
  return variant.trim();
}
