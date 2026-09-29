/**
 * @file relation-lock.ts
 * @brief 关系型操作的 advisory lock 工具：按 namespace+实体 ID 生成锁 key。
 * @description favorite/social 等用户-笔记关系操作以 pg_advisory_xact_lock 串行化同一 (user,note) 对的并发 toggle；key 由 namespace 盐 + Java long 哈希生成，与 Java 基线锁粒度完全一致。锁随事务结束自动释放。
 */
import type { SqlExecutor } from "../../db/sql-executor";
import { javaStringHashCode } from "./java-hash";

/**
 * 获取 PostgreSQL 事务级 advisory lock，锁在事务结束时自动释放，仅协调使用相同键算法的写路径。
 * 键算法与 Java 完全一致：从 long 17 开始，31*key + namespace.hashCode()，再 31*key + left、
 * 31*key + right；Java long 是 64 位有符号，用 BigInt 计算并序列化为有符号 64 位字符串，
 * 避免 JS number 精度丢失。
 */
export async function acquireRelationLock(
  tx: SqlExecutor,
  namespace: string,
  left: number,
  right: number,
): Promise<void> {
  // 哈希混合过程必须与 Java RelationLockUtil 逐字符一致：
  // 起点 long 17，依次乘 31 累加 namespace.hashCode()、left、right。
  // 用 BigInt 计算是因为中间值会超出 JS number 的 2^53 安全整数范围。
  let lockKey = BigInt(17);
  lockKey = BigInt(31) * lockKey + BigInt(javaStringHashCode(namespace));
  lockKey = BigInt(31) * lockKey + BigInt(left);
  lockKey = BigInt(31) * lockKey + BigInt(right);
  await tx.queryForObject<number>(
    // pg_advisory_xact_lock 返回 void 且阻塞到拿锁为止；包一层子查询产出
    // 单行哨兵值 1，使 queryForObject 有返回值。事务结束锁自动释放，
    // 同一 key 的并发写事务（如同一条关注关系的并发变更）在此串行化。
    "SELECT 1 FROM (SELECT pg_advisory_xact_lock(?)) AS relation_lock",
    [toSigned64String(lockKey)],
  );
}

/**
 * 把无符号 BigInt 截断为 Java long 语义的有符号 64 位并返回十进制字符串。
 * PostgreSQL advisory lock 的 key 是有符号 bigint，Java 计算结果可能为负；
 * 必须按 64 位回绕解释，否则同一关系在两侧会算出不同的锁 key。
 */
function toSigned64String(value: bigint): string {
  const modulus = BigInt(1) << BigInt(64); // 2^64
  const mask = modulus - BigInt(1); // 低 64 位掩码：截掉更高位
  const half = modulus >> BigInt(1); // 2^63：符号位分界
  const wrapped = value & mask;
  // 符号位为 1（>= 2^63）时减去 2^64 折算为负数，等价于 Java long 的溢出语义。
  return (wrapped >= half ? wrapped - modulus : wrapped).toString();
}