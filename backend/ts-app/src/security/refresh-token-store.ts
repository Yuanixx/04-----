/**
 * @file refresh-token-store.ts
 * @brief refresh 会话存储：Redis 白名单的 save/rotate(CAS)/revoke/revokeAll。
 * @description rotate 以旧令牌比对-替换（CAS）保证单次轮换：已撤销/已消费令牌轮换失败返回 false 由上层转 401。canonicalDeviceId 把空设备规范化为 DEFAULT_DEVICE_ID。封禁路径 revokeAll 踢全部会话。
 */
import { Injectable, Inject } from "@nestjs/common";
import { BusinessException } from "../common/exceptions/business-exception";
import { REDIS, RedisClient } from "../redis/redis.provider";
import { DEFAULT_DEVICE_ID } from "./jwt-token-provider";

const MAX_DEVICE_ID_LENGTH = 128;
const SESSION_PREFIX = "auth:refresh:";
const DEVICE_INDEX_PREFIX = "auth:refresh-devices:";

const ROTATE_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1
`;

/**
 * 基于 Redis 的 refresh-token 会话存储（移植自 Java RefreshTokenStore）。
 * 轮换通过 Lua 比较并替换，保证同一旧令牌在并发请求中最多成功一次；
 * 每个用户维护设备索引，批量撤销无需 KEYS 扫描。
 */
@Injectable()
export class RefreshTokenStore {
  constructor(@Inject(REDIS) private readonly redis: RedisClient) {}

  /** 规范化设备 ID：空白回退 default，超长直接拒绝（防止恶意超长键污染 Redis）。 */
  canonicalDeviceId(deviceId: string | null | undefined): string {
    const canonical =
      deviceId == null || deviceId.trim() === ""
        ? DEFAULT_DEVICE_ID
        : deviceId.trim();
    if (canonical.length > MAX_DEVICE_ID_LENGTH) {
      throw BusinessException.badRequest(
        "deviceId must be at most 128 characters",
      );
    }
    return canonical;
  }

  /** 写入会话并登记设备索引；索引 TTL 与会话对齐，避免残留空集合。 */
  async save(
    userId: number,
    deviceId: string | null | undefined,
    refreshToken: string,
    ttlMs: number,
  ): Promise<void> {
    const canonical = this.canonicalDeviceId(deviceId);
    const component = encodeDevice(canonical);
    const session = this.sessionKey(userId, component);
    const index = this.indexKey(userId);
    const pipeline = this.redis.pipeline();
    pipeline.set(session, refreshToken, "PX", ttlMs);
    pipeline.sadd(index, component);
    pipeline.expire(index, Math.ceil(ttlMs / 1000));
    await pipeline.exec();
  }

  /**
   * 原子轮换：仅当 Redis 中当前值与 presentedToken 一致时才替换为新令牌。
   * 返回 false 表示旧令牌已被并发请求抢先轮换或已失效，调用方必须拒绝本次刷新。
   */
  async rotate(
    userId: number,
    deviceId: string | null | undefined,
    presentedToken: string,
    replacementToken: string,
    ttlMs: number,
  ): Promise<boolean> {
    const canonical = this.canonicalDeviceId(deviceId);
    const component = encodeDevice(canonical);
    const session = this.sessionKey(userId, component);
    const index = this.indexKey(userId);
    const rotationResult = await this.redis.eval(
      ROTATE_SCRIPT,
      1,
      session,
      presentedToken,
      replacementToken,
      String(ttlMs),
    );
    if (Number(rotationResult) === 1) {
      const pipeline = this.redis.pipeline();
      pipeline.sadd(index, component);
      pipeline.expire(index, Math.ceil(ttlMs / 1000));
      await pipeline.exec();
      return true;
    }
    return false;
  }

  /** 撤销单设备会话并从索引移除；幂等，设备不存在时无副作用。 */
  async revoke(
    userId: number,
    deviceId: string | null | undefined,
  ): Promise<void> {
    const component = encodeDevice(this.canonicalDeviceId(deviceId));
    const pipeline = this.redis.pipeline();
    pipeline.del(this.sessionKey(userId, component));
    pipeline.srem(this.indexKey(userId), component);
    await pipeline.exec();
  }

  async revokeAll(userId: number): Promise<void> {
    const indexKey = this.indexKey(userId);
    const devices = await this.redis.smembers(indexKey);
    const pipeline = this.redis.pipeline();
    if (devices.length > 0) {
      for (const component of devices) {
        pipeline.del(this.sessionKey(userId, component));
      }
    }
    pipeline.del(indexKey);
    await pipeline.exec();
  }

  private sessionKey(userId: number, encodedDevice: string): string {
    return SESSION_PREFIX + userId + ":" + encodedDevice;
  }

  private indexKey(userId: number): string {
    return DEVICE_INDEX_PREFIX + userId;
  }
}

/**
 * 设备 ID 经 base64url 编码后进入 Redis 键：设备 ID 可能含 ':' 等字符，
 * 直接拼接会破坏 "prefix:userId:device" 的键结构，导致按前缀解析歧义。
 */
function encodeDevice(deviceId: string): string {
  return Buffer.from(deviceId, "utf8").toString("base64url");
}
