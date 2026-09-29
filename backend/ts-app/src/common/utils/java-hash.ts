/**
 * @file java-hash.ts
 * @brief Java String.hashCode 与 long 哈希算法的 TS 等价实现。
 * @description 用于生成与 Java 侧完全一致的 advisory lock key（BigInt 有符号 64 位序列化）。跨语言一致性是分布式锁正确性的前提，两侧任一改动都会导致锁粒度漂移，故有专门测试锁定。
 */
/** Java String.hashCode() 的 32 位有符号等价实现，保证哈希结果跨语言一致。 */
export function javaStringHashCode(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    // 31 进多项式滚动哈希：hash = 31*hash + char。
    // Math.imul 做 32 位整数乘法——普通乘法超出 2^53 后精度丢失，
    // 会与 Java 的 int 溢出回绕结果不一致；|0 把结果截断为有符号 32 位。
    hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0;
  }
  return hash;
}

/** Java Math.floorMod 的等价实现（JS % 对负数取余方向不同）。 */
export function floorMod(x: number, modulus: number): number {
  // JS 的 % 符号跟随被除数：-1 % 5 === -1；先加 modulus 再取模，折回 [0, modulus)。
  return ((x % modulus) + modulus) % modulus;
}
