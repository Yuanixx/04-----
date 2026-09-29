import { describe, expect, it } from "vitest";
import { loadAppConfig } from "./app-config";

/** 满足 JWT 校验的最小合法环境变量集：两个互不相同、长度 64 字节的密钥。 */
const VALID_ENV = {
  JWT_ACCESS_SECRET: "a".repeat(64),
  JWT_REFRESH_SECRET: "b".repeat(64),
};

/**
 * loadAppConfig 单元测试：固定配置解析的默认值快照与 fail-fast 行为，
 * 防止默认端口/池参数/召回通道权重等被无意改动（对应 Java AppConfigTest）。
 */
describe("loadAppConfig", () => {
  // 测试点：loadAppConfig 在仅提供 JDBC URL 时应拆解连接串并应用全部默认值。
  // 预置：合法 JWT 密钥 + SPRING_DATASOURCE_URL；
  // 步骤：解析后逐段断言 database/port/redis/kafka/jwt/storage/ml；
  // 预期：host/port/database 来自 URL，其余字段等于 application.yml 基线
  // （8082、localhost Redis、9092 broker、900000/604800000 过期、10MiB 上限等）。
  it("parses JDBC url and applies application.yml defaults", () => {
    // JDBC URL 拆解 + 其余字段全部走默认值：验证 application.yml 基线。
    const config = loadAppConfig({
      ...VALID_ENV,
      SPRING_DATASOURCE_URL: "jdbc:postgresql://db.internal:5433/recsys",
    });
    expect(config.database).toMatchObject({
      host: "db.internal",
      port: 5433,
      database: "recsys",
    });
    expect(config.database.user).toBe("recsys");
    expect(config.port).toBe(8082);
    expect(config.redis).toMatchObject({
      host: "localhost",
      port: 6379,
      timeoutMs: 2000,
    });
    expect(config.kafka.brokers).toEqual(["localhost:9092"]);
    expect(config.kafka.groupId).toBe("recsys-group");
    expect(config.jwt).toMatchObject({
      accessExpirationMs: 900000,
      refreshExpirationMs: 604800000,
    });
    expect(config.storage).toMatchObject({
      type: "local",
      rootDir: "./data/media",
      publicBaseUrl: "/media",
      maxImageBytes: 10485760,
    });
    expect(config.ml.servingUrl).toBe("http://localhost:8000");
  });

  // 测试点：七个召回通道的默认参数应与契约一致（权重/候选数/超时）。
  // 预置：仅合法 JWT 密钥；步骤：解析后逐通道 toEqual 断言；
  // 预期：hot(50,200ms,1.0)/vector(200,500ms,1.0) 完整匹配，
  // follow=0.8/new_note=0.6/tag=0.7/itemcf=0.8/explore=0.5——
  // 权重漂移会直接改变推荐结果。
  it("keeps the seven recall channel defaults", () => {
    // 七个召回通道的默认参数逐一断言：权重/候选数漂移会直接改变推荐结果。
    const config = loadAppConfig(VALID_ENV);
    expect(config.recall.channels.hot).toEqual({
      enabled: true,
      maxCandidates: 50,
      timeoutMs: 200,
      weight: 1.0,
    });
    expect(config.recall.channels.vector).toEqual({
      enabled: true,
      maxCandidates: 200,
      timeoutMs: 500,
      weight: 1.0,
    });
    expect(config.recall.channels.follow.weight).toBe(0.8);
    expect(config.recall.channels.new_note.weight).toBe(0.6);
    expect(config.recall.channels.tag.weight).toBe(0.7);
    expect(config.recall.channels.itemcf.weight).toBe(0.8);
    expect(config.recall.channels.explore.weight).toBe(0.5);
  });

  // 测试点：JWT 密钥在缺失/相同/过短三种情形下都应 fail-fast 终止启动。
  // 预置：空环境、相同密钥、短密钥三组输入；步骤：逐一解析并捕获异常；
  // 预期：错误文案分别为 "must be configured"/"must be different"/
  // "at least 32 bytes for HS256"。
  it("requires two different 32+ byte JWT secrets", () => {
    // 三种非法情形：缺失、相同、过短——都必须抛错终止启动。
    expect(() => loadAppConfig({})).toThrowError(
      "JWT secrets must be configured",
    );
    expect(() =>
      loadAppConfig({
        JWT_ACCESS_SECRET: "x".repeat(64),
        JWT_REFRESH_SECRET: "x".repeat(64),
      }),
    ).toThrowError("JWT access and refresh secrets must be different");
    expect(() =>
      loadAppConfig({
        JWT_ACCESS_SECRET: "short",
        JWT_REFRESH_SECRET: "b".repeat(64),
      }),
    ).toThrowError("JWT secrets must be at least 32 bytes for HS256");
  });

  // 测试点：ML serving URL 的尾斜杠应被裁掉，防止拼接出 "//predict" 非法 URL。
  // 预置：ML_SERVING_URL 以 "/" 结尾；步骤：解析后读取 servingUrl；
  // 预期："http://ml-serving:8123"（无尾斜杠）。
  it("trims the trailing slash of the ML serving URL (AppConfigTest parity)", () => {
    // 尾斜杠必须裁掉，否则拼接路径会产生 `//predict` 这类非法 URL。
    const config = loadAppConfig({
      ...VALID_ENV,
      ML_SERVING_URL: "http://ml-serving:8123/",
    });
    expect(config.ml.servingUrl).toBe("http://ml-serving:8123");
  });

  // 测试点：CORS 默认仅放行本地前端，覆盖值应按逗号拆分并去除空白。
  // 预置：默认环境与含空格的逗号分隔覆盖值两组输入；步骤：分别解析；
  // 预期：默认 ["http://localhost:3000"]，覆盖后为 ["http://a.com","http://*.b.com"]。
  it("defaults CORS to the web origin and reads the override list", () => {
    // 默认仅放行本地前端；覆盖值按逗号拆分并去除空白。
    expect(loadAppConfig(VALID_ENV).cors.allowedOriginPatterns).toEqual([
      "http://localhost:3000",
    ]);
    expect(
      loadAppConfig({
        ...VALID_ENV,
        CORS_ALLOWED_ORIGIN_PATTERNS: "http://a.com, http://*.b.com",
      }).cors.allowedOriginPatterns,
    ).toEqual(["http://a.com", "http://*.b.com"]);
  });

  // 测试点：非法端口（非数字/超范围/负数）应回退默认值而不是把 NaN 传下去。
  // 预置：四组非法端口环境变量；步骤：分别解析；
  // 预期：app=8082、redis=6379、minio=9000（全部默认值）。
  it("falls back to defaults for invalid numeric env ports", () => {
    // 非法端口（非数字/超范围/负数）一律回退默认值，而不是把 NaN 传下去。
    expect(
      loadAppConfig({
        ...VALID_ENV,
        TS_APP_PORT: "not-a-number",
        SERVER_PORT: "abc",
      }).port,
    ).toBe(8082);
    expect(loadAppConfig({ ...VALID_ENV, TS_APP_PORT: "70000" }).port).toBe(
      8082,
    );
    expect(
      loadAppConfig({ ...VALID_ENV, SPRING_DATA_REDIS_PORT: "NaN" }).redis.port,
    ).toBe(6379);
    expect(
      loadAppConfig({ ...VALID_ENV, APP_MINIO_PORT: "-1" }).storage.minio.port,
    ).toBe(9000);
  });

  // 测试点：合法端口应原样生效（字符串转数字）。
  // 预置：18080/6380/9001 三组合法端口；步骤：分别解析；
  // 预期：app/redis/minio 端口逐一等于输入值。
  it("accepts valid numeric env ports", () => {
    // 合法端口必须原样生效（字符串转数字）。
    expect(loadAppConfig({ ...VALID_ENV, TS_APP_PORT: "18080" }).port).toBe(
      18080,
    );
    expect(
      loadAppConfig({ ...VALID_ENV, SPRING_DATA_REDIS_PORT: "6380" }).redis
        .port,
    ).toBe(6380);
    expect(
      loadAppConfig({ ...VALID_ENV, APP_MINIO_PORT: "9001" }).storage.minio
        .port,
    ).toBe(9001);
  });
});
