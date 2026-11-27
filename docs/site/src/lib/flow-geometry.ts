/**
 * @file flow-geometry.ts
 * @brief 流程图几何计算：节点布局与连线路径的纯函数。
 * @description 输入节点/边定义输出坐标与贝塞尔路径；无副作用便于单测，是 flow-diagram 的数据来源。
 */
/**
 * 流程图数值守卫工具（渲染层轻量护栏）。
 *
 * 职责：把 FlowJson 中可能缺省或脏的可选数值字段安全转换为有限数，
 *       并夹取到调用方指定的区间。
 * 在门户中的角色：flow-diagram.tsx 所有坐标计算的必经入口，是 SVG
 *                 布局的数值安全层。
 * 数据来源与消费方：构建期产出的 FlowJson 可选字段（col/row/stage/
 *                   fromCol/toCol 等）；消费方仅为流程图布局函数。
 * 关键设计决策：只做护栏级容错、不做完整 schema 校验——Boundary 已前移
 *               到构建管线（scripts/docs/document-pipeline.ts），渲染层对
 *               脏数据一律回落而非抛错，保证单张坏图不拖垮整个页面。
 * 约束：回落值由调用方显式给出；本模块无状态、无副作用，
 *       位于渲染热路径上需保持 O(1)。
 */

/**
 * 把 unknown 值安全转换为有限数，失败时回落 fallback。
 *
 * 功能：null/undefined 直接回落；其余类型经 Number() 转换后校验有限性
 *       （NaN/Infinity 均视为失败）。
 * 参数：value 待转换值（任意类型）；fallback 转换失败时的回落值。
 * 返回：有限数——原值或 fallback。
 * 副作用：无。
 * 抛错：无——任何非法输入都回落，渲染层不允许因脏数据中断。
 */
export function toFiniteNumber(value: unknown, fallback: number): number {
  if (value == null) return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 截断为整数并夹取到 [min, max] 区间。
 *
 * 功能：非有限输入回落 min；Math.trunc 去小数后做 min/max 双向夹取。
 * 参数：value 输入数值；min 下界（兼作非法值回落目标，通常是网格原点
 *       0，是最安全的落点）；max 上界。
 * 返回：区间内的整数。
 * 副作用：无。
 * 抛错：无。
 */
export function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
