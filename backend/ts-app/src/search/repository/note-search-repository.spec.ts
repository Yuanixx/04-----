import { describe, expect, it, vi } from "vitest";
import { ElasticsearchClient } from "../config/elasticsearch-client";
import { NoteDocument } from "../domain/note-document";
import { NoteSearchRepository } from "./note-search-repository";

/**
 * 索引仓储边界测试：锁定「ES 未启用必须抛错」「删除幂等（404 不算失败）」
 * 两条语义，避免消费链路把正常事件或无意义重试推进死信队列。
 */
describe("NoteSearchRepository", () => {
  function createRepository(deleteImpl = vi.fn(async () => ({}))) {
    const client = { delete: deleteImpl, index: vi.fn(async () => ({})) };
    const repository = new NoteSearchRepository(
      client as unknown as ElasticsearchClient,
    );
    return { repository, client, deleteImpl };
  }

  // 测试点：ES 关闭（client=null）时删除必须抛错，不能静默返回假装已删除。
  it("throws when elasticsearch is not enabled", async () => {
    const repository = new NoteSearchRepository(null);

    await expect(repository.deleteById(42)).rejects.toThrow(
      "Elasticsearch is not enabled",
    );
    await expect(
      repository.save({ id: 42 } as unknown as NoteDocument),
    ).rejects.toThrow("Elasticsearch is not enabled");
  });

  // 测试点：文档本就不存在（ResponseError 顶层 statusCode=404）时删除视为成功。
  it("treats a missing document as a successful delete", async () => {
    const { repository, deleteImpl } = createRepository(
      vi.fn(async () => {
        throw Object.assign(new Error("document_missing_exception"), {
          statusCode: 404,
        });
      }),
    );

    await expect(repository.deleteById(42)).resolves.toBeUndefined();
    expect(deleteImpl).toHaveBeenCalledWith({ index: "notes", id: "42" });
  });

  // 测试点：部分客户端版本把状态码放在 meta 里，同样必须识别为幂等成功。
  it("treats a missing document reported through meta as success", async () => {
    const { repository } = createRepository(
      vi.fn(async () => {
        throw Object.assign(new Error("not_found"), {
          meta: { statusCode: 404 },
        });
      }),
    );

    await expect(repository.deleteById(42)).resolves.toBeUndefined();
  });

  // 测试点：其它 ES 故障（如 503）必须上抛，交给消费边界写 DLQ。
  it("rethrows non 404 failures", async () => {
    const { repository } = createRepository(
      vi.fn(async () => {
        throw Object.assign(new Error("cluster_block_exception"), {
          statusCode: 503,
        });
      }),
    );

    await expect(repository.deleteById(42)).rejects.toThrow(
      "cluster_block_exception",
    );
  });
});
