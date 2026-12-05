import { describe, expect, it, vi } from "vitest";
import { BusinessException } from "../../common/exceptions/business-exception";
import type { Db } from "../../db/kysely";
import type { SearchOutboxService } from "../../outbox/search-outbox.service";
import type { NoteImageRepository } from "../repository/note-image.repository";
import type { NoteRepository } from "../repository/note.repository";
import type { NoteTagRepository } from "../repository/note-tag.repository";
import { NoteService } from "./note.service";
import { SensitiveWordMatcher } from "../../moderation/sensitive-word";

/**
 * 发布链路敏感词前置拦截测试：命中即 400，且不进入数据库事务。
 * 仓储与事务用空桩替代，断言失败发生在写库之前。
 */
describe("NoteService sensitive word gate", () => {
  const transaction = vi.fn();

  /** 构造只带敏感词扫描器的最小服务实例。 */
  function createService(): NoteService {
    return new NoteService(
      {} as NoteRepository,
      {} as NoteImageRepository,
      {} as NoteTagRepository,
      { transaction } as unknown as Db,
      { enqueue: vi.fn() } as unknown as SearchOutboxService,
      new SensitiveWordMatcher(["违规推广"]),
    );
  }

  // 测试点：正文命中敏感词时发布被拒绝，且没有开启数据库事务。
  it("rejectsPublishingWhenContentHitsTheWordList", async () => {
    await expect(
      createService().createNote(
        7,
        "正常标题",
        "这里包含违规推广信息",
        null,
        "PUBLIC",
        [],
        [],
      ),
    ).rejects.toThrow(BusinessException);
    expect(transaction).not.toHaveBeenCalled();
  });

  // 测试点：标签同样在扫描范围内（避免把违规词塞进标签绕过）。
  it("scansTagsAsWellAsTitleAndContent", async () => {
    await expect(
      createService().createNote(
        7,
        "正常标题",
        "正常正文",
        null,
        "PUBLIC",
        ["违规推广"],
        [],
      ),
    ).rejects.toThrow(/敏感词/);
  });
});
