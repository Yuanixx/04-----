/**
 * @file recommendation-config.service.ts
 * @brief 推荐运行时配置读取器：Redis Hash section 的类型化访问 + 5 秒 TTL 缓存。
 * @description 支持标准 JSON 与历史 Java Map 两种格式；getDouble/getInt/getBoolean/getLongList 全部带默认值回退——NaN/Infinity/非数值/Redis 故障一律视为空配置，保证配置中心抖动不致在线不可用。section 级进程内缓存 TTL 5 秒，invalidate 立即失效。
 */
import { Inject, Injectable } from "@nestjs/common";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";

/**
 * 推荐运行时配置读取器（对应 Java RecommendationConfigService）。
 * 管理端把 ranking/recall/rerank/coldStart 等顶层 section 以 JSON 存在 Redis Hash {@code rec:config} 中，
 * 在线链路通过本类统一解析。每个 section 在进程内缓存 5 秒；Redis 不可用或 section 无法解析时按空配置缓存，
 * 数值访问器返回调用方提供的默认值，列表访问器返回空数组；布尔值只要存在就按 Java 布尔解析规则处理
 * （非法文本会成为 false）。故障恢复后最多还会受该缓存周期影响。
 * 与 Java 的差异：ioredis 是异步 API，因此所有访问器均为 async；JSON 解析使用原生 JSON.parse。
 */
@Injectable()
export class RecommendationConfigService {
  private static readonly CONFIG_KEY = "rec:config";
  private static readonly CACHE_TTL_MS = 5000;

  private readonly cache = new Map<string, CacheEntry>();

  constructor(@Inject(REDIS) private readonly redis: RedisClient) {}

  /** 读取有限浮点参数；缺失、非法值或 Redis/解析降级后的空 section 返回给定默认值。 */
  async getDouble(
    section: string,
    key: string,
    defaultValue: number,
  ): Promise<number> {
    const configValue = (await this.section(section))[key];
    let parsed: number;
    try {
      parsed =
        typeof configValue === "number"
          ? configValue
          : configValue != null
            ? parseDoubleStrict(String(configValue))
            : defaultValue;
    } catch {
      return defaultValue;
    }
    return Number.isFinite(parsed) ? parsed : defaultValue;
  }

  /** 读取整数参数；Number 使用截断语义（对应 Java intValue），非法文本回退给定默认值。 */
  async getInt(
    section: string,
    key: string,
    defaultValue: number,
  ): Promise<number> {
    const configValue = (await this.section(section))[key];
    if (typeof configValue === "number") {
      return Math.trunc(configValue);
    }
    try {
      return configValue != null
        ? parseLongStrict(String(configValue))
        : defaultValue;
    } catch {
      return defaultValue;
    }
  }

  /** 读取布尔参数；仅字段缺失使用默认值，存在的任意文本遵循 Java 布尔解析规则（忽略大小写的 true）。 */
  async getBoolean(
    section: string,
    key: string,
    defaultValue: boolean,
  ): Promise<boolean> {
    const configValue = (await this.section(section))[key];
    return configValue == null
      ? defaultValue
      : String(configValue).toLowerCase() === "true";
  }

  /** 读取字符串参数；字段缺失、空白或依赖故障时返回给定默认值，避免空串被当成合法枚举值。 */
  async getString(
    section: string,
    key: string,
    defaultValue: string,
  ): Promise<string> {
    const configValue = (await this.section(section))[key];
    if (configValue == null) return defaultValue;
    const text = String(configValue).trim();
    return text === "" ? defaultValue : text;
  }

  /** 读取 ID 列表并逐项转 long；坏元素被跳过，字段不是列表或依赖故障时返回空数组。 */
  async getLongList(section: string, key: string): Promise<number[]> {
    const configValue = (await this.section(section))[key];
    if (!Array.isArray(configValue)) {
      return [];
    }
    const result: number[] = [];
    for (const item of configValue) {
      try {
        result.push(
          typeof item === "number"
            ? Math.trunc(item)
            : parseLongStrict(String(item)),
        );
      } catch {
        // 单个坏值不应影响整份运营配置。
      }
    }
    return result;
  }

  /** 清空进程内全部 section 缓存；不修改 Redis，后续首次读取将同步重新加载。 */
  invalidate(): void {
    this.cache.clear();
  }

  private async section(section: string): Promise<Record<string, unknown>> {
    const now = performance.now();
    const cached = this.cache.get(section);
    if (
      cached != null &&
      now - cached.loadedAtMs < RecommendationConfigService.CACHE_TTL_MS
    ) {
      return cached.values;
    }

    const loaded = await this.loadSection(section);
    this.cache.set(section, { values: loaded, loadedAtMs: now });
    return loaded;
  }

  private async loadSection(section: string): Promise<Record<string, unknown>> {
    try {
      const raw = await this.redis.hget(
        RecommendationConfigService.CONFIG_KEY,
        section,
      );
      if (raw == null) {
        return {};
      }
      const text = String(raw).trim();
      if (text.startsWith("{")) {
        try {
          return JSON.parse(text) as Record<string, unknown>;
        } catch {
          return parseLegacyJavaMap(text);
        }
      }
      return parseLegacyJavaMap(text);
    } catch {
      return {};
    }
  }
}

/** 对应 Java Double.parseDouble 的常用数值文本；空串、空白和非法文本抛错，hex-float 语法不被支持（JS Number 语义差异，见完成报告偏差说明）。 */
function parseDoubleStrict(text: string): number {
  if (text.trim() === "") {
    throw new Error("empty");
  }
  const parsed = Number(text);
  if (Number.isNaN(parsed)) {
    throw new Error("not a number");
  }
  return parsed;
}

/** 对应 Java Long.parseLong 的严格十进制整数解析：可带符号、只允许纯数字。 */
function parseLongStrict(text: string): number {
  if (!/^[+-]?\d+$/.test(text)) {
    throw new Error("not an integer");
  }
  return Number(text);
}

/** 兼容历史上 String.valueOf(Map) 写入的 {key=value, ...} 格式。 */
function parseLegacyJavaMap(text: string): Record<string, unknown> {
  if (!text.startsWith("{") || !text.endsWith("}")) {
    return {};
  }
  const body = text.slice(1, -1).trim();
  if (body === "") {
    return {};
  }
  const result: Record<string, unknown> = {};
  for (const part of body.split(",")) {
    const pair = part.trim().split("=", 2);
    if (pair.length !== 2) {
      continue;
    }
    const key = pair[0];
    const value = pair[1];
    // pair.length===2 已保证两段存在，守卫仅为满足 noUncheckedIndexedAccess。
    if (key == null || value == null || key.trim() === "") {
      continue;
    }
    result[key.trim()] = value.trim();
  }
  return result;
}

interface CacheEntry {
  values: Record<string, unknown>;
  loadedAtMs: number;
}
