/**
 * @file app-config.ts
 * @brief 类型化应用配置加载器 loadAppConfig(env)：环境变量 → 强类型 AppConfig。
 * @description 解析 JDBC URL、端口（非法值回退默认）、JWT 双密钥（缺失/相同/<32 字节 fail-fast）、召回通道七组默认参数、CORS 与 ML serving 地址（裁尾斜杠）。导出 APP_CONFIG 注入令牌；默认值快照有测试锁定，防止无意改动基线。
 */
/**
 * 应用配置模块：集中定义类型化配置结构与环境变量解析入口。
 *
 * 环境变量名刻意沿用 Spring 命名（SPRING_DATASOURCE_URL 等），保证与历史 Java
 * 部署脚本/Compose 文件兼容；解析结果通过 APP_CONFIG 注入 token 全局共享。
 * 所有默认值只在此处出现一次，其他模块禁止各自读取 process.env。
 */

/** 召回通道标识，与 recall orchestrator 注册的通道一一对应，新增通道需同步 DEFAULT_RECALL_CHANNELS。 */
export type RecallChannelId =
  | "hot"
  | "vector"
  | "semantic"
  | "follow"
  | "new_note"
  | "tag"
  | "itemcf"
  | "explore";

/** 单个召回通道的运行参数：候选上限、超时与粗排融合权重由 rerank 消费。 */
export interface RecallChannelConfig {
  enabled: boolean;
  maxCandidates: number;
  timeoutMs: number;
  weight: number;
}

/**
 * 全应用类型化配置。字段在 loadAppConfig 中一次性解析完成，
 * 运行期视为只读；需要新配置时先扩展此接口再补 env 解析，避免散落的字符串读取。
 */
export interface AppConfig {
  /** HTTP 监听端口（默认 8082，兼容原 Spring 的 SERVER_PORT）。 */
  port: number;
  database: {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
    /** 连接池上限：并发查询超过此数将在池上排队。 */
    max: number;
    /** 连接池保活最小连接数，避免冷启动建连延迟。 */
    min: number;
  };
  redis: {
    host: string;
    port: number;
    /** 建连超时（毫秒），透传给 ioredis connectTimeout。 */
    timeoutMs: number;
  };
  kafka: {
    brokers: string[];
    /** 消费者组 ID：behavior 等事件消费按组分区，同组内负载均衡。 */
    groupId: string;
    /** 无已提交位移时的起始消费位置；earliest 保证事件不丢。 */
    autoOffsetReset: "earliest" | "latest";
  };
  cors: {
    /** 支持 * 通配的 Origin 白名单模式列表（逗号分隔的环境变量解析而来）。 */
    allowedOriginPatterns: string[];
  };
  elasticsearch: {
    /** 总开关：默认关闭，本地开发无需部署 ES。 */
    enabled: boolean;
    uris: string[];
  };
  /** 事务性 outbox 的 relay 参数：把业务事务内落库的事件搬到 Kafka。 */
  outbox: {
    /** 总开关：关闭后只写 outbox 不投递（用于纯读压测或排障），事件仍会积压在表里。 */
    enabled: boolean;
    /** 轮询间隔（毫秒）：越小延迟越低、空转越多；默认 1s 与索引的最终一致性目标匹配。 */
    relayIntervalMs: number;
    /** 单轮最多投递条数：限制单轮占用连接与 broker 的时间。 */
    batchSize: number;
    /** 单条事件的最大尝试次数：达到即置 FAILED，停止自动重试。 */
    maxAttempts: number;
  };
  storage: {
    /** 媒体存储后端：local=本地磁盘目录，minio=S3 兼容对象存储。 */
    type: "local" | "minio";
    rootDir: string;
    publicBaseUrl: string;
    /** 单张图片大小上限：10485760 = 10 MB，防上传打满内存/磁盘。 */
    maxImageBytes: number;
    /** 允许的图片 MIME 白名单，拦截伪装成图片的其他文件。 */
    allowedContentTypes: string[];
    minio: {
      endpoint: string;
      port: number;
      useSsl: boolean;
      accessKey: string;
      secretKey: string;
      bucket: string;
    };
  };
  /** Python 推理服务（向量召回等 ML 调用）的基地址。 */
  ml: { servingUrl: string };
  jwt: {
    accessSecret: string;
    refreshSecret: string;
    /** access token 有效期：900000 ms = 15 分钟，短生命周期降低泄露风险。 */
    accessExpirationMs: number;
    /** refresh token 有效期：604800000 ms = 7 天。 */
    refreshExpirationMs: number;
  };
  recall: { channels: Record<RecallChannelId, RecallChannelConfig> };
  /** 内容安全：敏感词追加表，内置基础词表在 moderation 模块，环境变量只能追加不能删除。 */
  moderation: {
    sensitiveWords: string[];
    /**
     * AI 审核：默认关闭，关闭时发布链路完全不调用审核提供者。
     * 开启后只写 audit_task.risk_score/ai_result；自动通过/拒绝还需显式打开 autoApprove/autoReject。
     */
    aiAudit: {
      enabled: boolean;
      provider: string;
      autoRejectThreshold: number;
      autoApproveThreshold: number;
      autoReject: boolean;
      autoApprove: boolean;
    };
  };
}

/** 各召回通道默认参数：超时取 P99 内存查询量级，权重决定粗排融合时的通道话语权。 */
const DEFAULT_RECALL_CHANNELS: Record<RecallChannelId, RecallChannelConfig> = {
  hot: { enabled: true, maxCandidates: 50, timeoutMs: 200, weight: 1.0 },
  vector: { enabled: true, maxCandidates: 200, timeoutMs: 500, weight: 1.0 },
  semantic: { enabled: true, maxCandidates: 100, timeoutMs: 300, weight: 0.9 },
  follow: { enabled: true, maxCandidates: 50, timeoutMs: 200, weight: 0.8 },
  new_note: { enabled: true, maxCandidates: 50, timeoutMs: 200, weight: 0.6 },
  tag: { enabled: true, maxCandidates: 100, timeoutMs: 200, weight: 0.7 },
  itemcf: { enabled: true, maxCandidates: 100, timeoutMs: 300, weight: 0.8 },
  explore: { enabled: true, maxCandidates: 50, timeoutMs: 200, weight: 0.5 },
};

export interface JdbcUrlParts {
  host: string;
  port: number;
  database: string;
}

/**
 * 解析 Spring 风格 JDBC URL 为连接三要素。
 * 格式非法直接抛错而非回退默认库——连错数据库比启动失败严重得多。
 */
export function parseJdbcUrl(url: string): JdbcUrlParts {
  const match = /^jdbc:postgresql:\/\/([^:/]+):(\d+)\/([^?]+)/.exec(url.trim());
  if (!match) {
    throw new Error(`Invalid JDBC URL: ${url}`);
  }
  const host = match[1];
  const portRaw = match[2];
  const database = match[3];
  // 正则已保证三个捕获组存在，守卫仅为满足 noUncheckedIndexedAccess。
  if (host == null || portRaw == null || database == null) {
    throw new Error(`Invalid JDBC URL: ${url}`);
  }
  return { host, port: Number(portRaw), database };
}

/** 去除 URL 尾部所有斜杠，用于规范化外部配置的 base URL（避免拼接出 `//path`）。 */
export function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/**
 * 解析端口类环境变量：缺失、非整数或超出 1-65535 时回退默认值并告警，
 * 避免非法配置把 NaN 传进监听/连接逻辑。
 */
function envPort(
  raw: string | undefined,
  name: string,
  fallback: number,
): number {
  if (raw == null || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    console.warn(
      `[config] invalid ${name}="${raw}", falling back to ${fallback}`,
    );
    return fallback;
  }
  return parsed;
}

/**
 * 解析正整数环境变量：缺失或非正整数时回退默认值并告警。
 * 与 envPort 分开是因为 relay 间隔、批量大小等参数没有 65535 上界，
 * 但同样不能接受 0 或负数（会导致轮询空转或取件永远为空）。
 */
function envPositiveInt(
  raw: string | undefined,
  name: string,
  fallback: number,
): number {
  if (raw == null || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1) {
    console.warn(
      `[config] invalid ${name}="${raw}", falling back to ${fallback}`,
    );
    return fallback;
  }
  return parsed;
}

/**
 * 解析 [0,1] 区间阈值：缺失、非有限数或越界时回退默认值并告警，
 * 避免非法阈值让自动分流把整批内容判成同一结果。
 */
function parseUnitInterval(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    console.warn(
      `[config] invalid unit interval "${raw}", falling back to ${fallback}`,
    );
    return fallback;
  }
  return parsed;
}

/**
 * 从环境变量构建完整配置。启动期 fail-fast：JWT 密钥缺失/过短/相同、MinIO 凭据
 * 缺失都直接抛错终止启动，而不是带病运行。端口类变量非法时回退默认值并告警。
 */
export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // 数据库连接串：沿用 Spring 变量名；缺失时回退本地开发库。
  const jdbc = parseJdbcUrl(
    env.SPRING_DATASOURCE_URL ?? "jdbc:postgresql://localhost:5432/recsys",
  );

  // JWT 密钥三重校验：必须配置、两者必须不同、必须 >= 32 字节
  // （HS256 要求 256 位密钥强度）。任一不满足直接终止启动（fail-fast），
  // 避免上线后才发现 token 可被伪造或密钥复用导致 refresh token 连坐泄露。
  const accessSecret = env.JWT_ACCESS_SECRET ?? "";
  const refreshSecret = env.JWT_REFRESH_SECRET ?? "";
  if (!accessSecret || !refreshSecret) {
    throw new Error(
      "JWT secrets must be configured (JWT_ACCESS_SECRET / JWT_REFRESH_SECRET)",
    );
  }
  if (accessSecret === refreshSecret) {
    throw new Error("JWT access and refresh secrets must be different");
  }
  if (
    Buffer.byteLength(accessSecret, "utf8") < 32 ||
    Buffer.byteLength(refreshSecret, "utf8") < 32
  ) {
    throw new Error("JWT secrets must be at least 32 bytes for HS256");
  }

  // ES 开关：仅字面量 "true" 视为开启，其余一律关闭。
  const esEnabled = env.APP_ELASTICSEARCH_ENABLED === "true";

  // 存储后端：非 "minio" 一律回落本地磁盘；选 minio 时凭据必须齐全。
  const storageType = env.APP_STORAGE_TYPE === "minio" ? "minio" : "local";
  const minioAccessKey = env.APP_MINIO_ACCESS_KEY ?? "";
  const minioSecretKey = env.APP_MINIO_SECRET_KEY ?? "";
  if (storageType === "minio" && (!minioAccessKey || !minioSecretKey)) {
    throw new Error(
      "MinIO credentials must be configured (APP_MINIO_ACCESS_KEY / APP_MINIO_SECRET_KEY)",
    );
  }

  return {
    // 端口回退链：TS_APP_PORT 优先，兼容原 Spring 的 SERVER_PORT，最终 8082。
    port: envPort(env.TS_APP_PORT ?? env.SERVER_PORT, "TS_APP_PORT", 8082),
    database: {
      host: jdbc.host,
      port: jdbc.port,
      database: jdbc.database,
      user: env.SPRING_DATASOURCE_USERNAME ?? "recsys",
      password: env.SPRING_DATASOURCE_PASSWORD ?? "recsys123",
      // 池参数暂不支持环境变量覆盖，固定 20/5（与 Java Hikari 默认对齐）。
      max: 20,
      min: 5,
    },
    redis: {
      host: env.SPRING_DATA_REDIS_HOST ?? "localhost",
      port: envPort(env.SPRING_DATA_REDIS_PORT, "SPRING_DATA_REDIS_PORT", 6379),
      timeoutMs: 2000,
    },
    kafka: {
      brokers: [env.SPRING_KAFKA_BOOTSTRAP_SERVERS ?? "localhost:9092"],
      groupId: "recsys-group",
      autoOffsetReset: "earliest",
    },
    cors: {
      // 白名单：逗号分隔，逐项去空白并过滤空段（容忍尾逗号）。
      allowedOriginPatterns: (
        env.CORS_ALLOWED_ORIGIN_PATTERNS ?? "http://localhost:3000"
      )
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0),
    },
    elasticsearch: {
      enabled: esEnabled,
      uris: [env.SPRING_ELASTICSEARCH_URIS ?? "http://localhost:9200"],
    },
    outbox: {
      // 默认开启：outbox 只在有事件写入时才查表，空表下的轮询是一条索引扫描。
      enabled: env.APP_SEARCH_OUTBOX_ENABLED !== "false",
      relayIntervalMs: envPositiveInt(
        env.APP_SEARCH_OUTBOX_RELAY_INTERVAL_MS,
        "APP_SEARCH_OUTBOX_RELAY_INTERVAL_MS",
        1000,
      ),
      batchSize: envPositiveInt(
        env.APP_SEARCH_OUTBOX_BATCH_SIZE,
        "APP_SEARCH_OUTBOX_BATCH_SIZE",
        100,
      ),
      maxAttempts: envPositiveInt(
        env.APP_SEARCH_OUTBOX_MAX_ATTEMPTS,
        "APP_SEARCH_OUTBOX_MAX_ATTEMPTS",
        10,
      ),
    },
    storage: {
      type: storageType,
      rootDir: env.APP_STORAGE_ROOT_DIR ?? "./data/media",
      publicBaseUrl: env.APP_STORAGE_PUBLIC_BASE_URL ?? "/media",
      // 10 MB 图片上限与 MIME 白名单：上传侧的硬限制，防止恶意大文件。
      maxImageBytes: 10485760,
      allowedContentTypes: [
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif",
      ],
      minio: {
        endpoint: env.APP_MINIO_ENDPOINT ?? "localhost",
        port: envPort(env.APP_MINIO_PORT, "APP_MINIO_PORT", 9000),
        useSsl: env.APP_MINIO_USE_SSL === "true",
        accessKey: minioAccessKey,
        secretKey: minioSecretKey,
        bucket: env.APP_MINIO_BUCKET ?? "recsys-media",
      },
    },
    ml: {
      servingUrl: trimTrailingSlash(
        env.ML_SERVING_URL ?? "http://localhost:8000",
      ),
    },
    jwt: {
      accessSecret,
      refreshSecret,
      // 15 分钟 / 7 天：与 Java application.yml 中的过期配置一致。
      accessExpirationMs: 900000,
      refreshExpirationMs: 604800000,
    },
    // 浅拷贝一份默认通道参数，避免运行期修改污染模块级常量。
    recall: { channels: { ...DEFAULT_RECALL_CHANNELS } },
    moderation: {
      // 逗号（中英文）或空白分隔；逐项去空白并丢弃空段，容忍尾分隔符。
      sensitiveWords: (env.APP_MODERATION_SENSITIVE_WORDS ?? "")
        .split(/[,，\s]+/)
        .map((word) => word.trim())
        .filter((word) => word.length > 0),
      aiAudit: {
        // 默认关闭：不改变现有发布语义，需要显式开启才会写风险分与 AI 结论。
        enabled: env.APP_AI_AUDIT_ENABLED === "true",
        provider: (env.APP_AI_AUDIT_PROVIDER ?? "heuristic").trim(),
        autoRejectThreshold: parseUnitInterval(
          env.APP_AI_AUDIT_REJECT_THRESHOLD,
          0.8,
        ),
        autoApproveThreshold: parseUnitInterval(
          env.APP_AI_AUDIT_APPROVE_THRESHOLD,
          0.2,
        ),
        // 自动分流默认关闭：只记录建议，最终裁决仍由人工审核完成。
        autoReject: env.APP_AI_AUDIT_AUTO_REJECT === "true",
        autoApprove: env.APP_AI_AUDIT_AUTO_APPROVE === "true",
      },
    },
  };
}

export const APP_CONFIG = Symbol("APP_CONFIG");
