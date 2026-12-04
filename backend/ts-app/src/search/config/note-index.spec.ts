import { describe, expect, it, vi } from "vitest";
import type { ElasticsearchClient } from "./elasticsearch-client";
import {
  NOTE_INDEX_MAPPINGS,
  NOTE_INDEX_NAME,
  ensureNoteIndex,
} from "./note-index";
import { SearchIndexInitializer } from "./search-index-initializer";

/** 构造只含 indices.exists/create 的假 client，返回值由用例注入。 */
function fakeClient(options: {
  exists: boolean | Error;
  create?: () => Promise<unknown>;
}): {
  client: ElasticsearchClient;
  exists: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
} {
  const exists = vi.fn(async () => {
    if (options.exists instanceof Error) throw options.exists;
    return options.exists;
  });
  const create = vi.fn(options.create ?? (async () => ({ acknowledged: true })));
  return {
    client: { indices: { exists, create } } as unknown as ElasticsearchClient,
    exists,
    create,
  };
}

/**
 * notes 索引 mapping 与初始化契约测试。
 * 重点：term 精确过滤依赖 keyword 字段，若回落动态 mapping 搜索会永久零命中；
 * 初始化必须幂等（多实例并发启动只有一个创建成功），失败只降级不崩。
 */
describe("NoteIndexBootstrapTest", () => {
  // 测试点：索引缺失时按显式 mapping 创建，且 status/visibility/tags 必须是 keyword。
  // 预置：exists=false 的假 client；步骤：调用 ensureNoteIndex 并检查 create 参数；
  // 预期：create 收到 index=notes 与 keyword mapping，title/content 为 text。
  it("createsIndexWithExplicitKeywordMappingWhenMissing", async () => {
    const fake = fakeClient({ exists: false });

    await ensureNoteIndex(fake.client);

    expect(fake.exists).toHaveBeenCalledWith({ index: NOTE_INDEX_NAME });
    expect(fake.create).toHaveBeenCalledTimes(1);
    const payload = fake.create.mock.calls[0]?.[0] as {
      index: string;
      mappings: typeof NOTE_INDEX_MAPPINGS;
    };
    expect(payload.index).toBe("notes");
    expect(payload.mappings.properties.status).toEqual({ type: "keyword" });
    expect(payload.mappings.properties.visibility).toEqual({ type: "keyword" });
    expect(payload.mappings.properties.tags).toEqual({ type: "keyword" });
    expect(payload.mappings.properties.title).toMatchObject({ type: "text" });
    expect(payload.mappings.properties.content).toMatchObject({ type: "text" });
  });

  // 测试点：索引已存在时不得重复创建（避免启动期覆盖线上 mapping）。
  // 预置：exists=true；步骤：调用 ensureNoteIndex；
  // 预期：create 调用次数为 0。
  it("skipsCreationWhenIndexAlreadyExists", async () => {
    const fake = fakeClient({ exists: true });

    await ensureNoteIndex(fake.client);

    expect(fake.create).not.toHaveBeenCalled();
  });

  // 测试点：并发启动竞争下 resource_already_exists_exception 必须视为成功。
  // 预置：exists=false 且 create 抛该错误；步骤：调用 ensureNoteIndex；
  // 预期：不抛异常，便于多实例同时启动。
  it("treatsConcurrentCreationAsSuccess", async () => {
    const fake = fakeClient({
      exists: false,
      create: async () => {
        throw { body: { error: { type: "resource_already_exists_exception" } } };
      },
    });

    await expect(ensureNoteIndex(fake.client)).resolves.toBeUndefined();
  });

  // 测试点：其他 ES 错误必须上抛，由调用方决定降级而不是被吞掉。
  // 预置：exists 抛连接异常；步骤：调用 ensureNoteIndex；
  // 预期：reject 且错误消息透传。
  it("propagatesUnrelatedFailures", async () => {
    const fake = fakeClient({ exists: new Error("connection refused") });

    await expect(ensureNoteIndex(fake.client)).rejects.toThrow(
      /connection refused/,
    );
  });

  // 测试点：ES 关闭时初始化器是 no-op；初始化失败只告警不阻断启动。
  // 预置：null client 与 create 抛错的 client；步骤：调用 onModuleInit；
  // 预期：null 时无 ES 调用；抛错时 resolve 并输出 [ALERT] 警告。
  it("initializerDegradesWithoutCrashing", async () => {
    const disabled = new SearchIndexInitializer(null);
    await expect(disabled.onModuleInit()).resolves.toBeUndefined();

    const fake = fakeClient({
      exists: false,
      create: async () => {
        throw new Error("es unavailable");
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        new SearchIndexInitializer(fake.client).onModuleInit(),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("[ALERT]"));
    } finally {
      warn.mockRestore();
    }
  });
});
