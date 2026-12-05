import { describe, expect, it, vi } from "vitest";
import type { SearchOutboxService } from "../../outbox/search-outbox.service";
import type { NoteImageRepository } from "../repository/note-image.repository";
import type { NoteRepository } from "../repository/note.repository";
import type { NoteTagRepository } from "../repository/note-tag.repository";
import { NoteService } from "./note.service";

/**
 * 发布链路与事务性 outbox 的边界：事件必须与业务写入同事务，
 * 补记的状态事件失败时不能把「已经发布成功」变成 500。
 * 这两个语义一旦退回去，前者会丢索引事件，后者会让用户重试发出重复笔记。
 */
describe("NoteService outbox integration", () => {
  /** 构造最小服务：事务桩把回调里的 trx 暴露出来，便于断言事件写在哪。 */
  function createService(options: { failStatusEvent?: boolean } = {}) {
    const savedNote = {
      id: 55,
      user_id: 7,
      title: "标题",
      content: "正文",
      status: "PENDING",
      visibility: "PUBLIC",
      category_id: null,
      created_at: new Date(),
      updated_at: new Date(),
    };
    const enqueue = vi.fn(
      async (_executor: unknown, event: { topic: string }) => {
        if (options.failStatusEvent && event.topic === "note_status_changed") {
          throw new Error("outbox unavailable");
        }
      },
    );
    // 事务桩：execute 直接以 trx 调用回调，trx 同时满足 insertInto 链式调用。
    const trx = {
      insertInto: () => ({
        values: () => ({ execute: async () => undefined }),
      }),
    };
    const db = {
      transaction: () => ({ execute: (cb: (t: unknown) => unknown) => cb(trx) }),
    };
    const noteRepository = {
      save: vi.fn().mockResolvedValue(savedNote),
      findById: vi.fn().mockResolvedValue(savedNote),
    };
    const service = new NoteService(
      noteRepository as unknown as NoteRepository,
      {} as NoteImageRepository,
      {} as NoteTagRepository,
      db as never,
      { enqueue } as unknown as SearchOutboxService,
    );
    return { service, enqueue, trx, db, savedNote };
  }

  // 测试点：note_created 必须写进业务事务句柄，随后的状态事件走连接池独立补记。
  // 预置：仓储 save 返回 id=55；步骤：createNote；预期：共两次 enqueue——
  // 第一次 executor 是事务对象、topic=note_created、key=noteId；第二次 executor
  // 是 db、topic=note_status_changed。两条事件分属不同事务边界，混用会丢索引。
  it("enqueues note_created with the business transaction", async () => {
    const { service, enqueue, trx, db } = createService();

    const note = await service.createNote(
      7,
      "标题",
      "正文",
      null,
      "PUBLIC",
      [],
      [],
    );

    expect(note.id).toBe(55);
    expect(enqueue).toHaveBeenCalledTimes(2);
    const [executor, event] = enqueue.mock.calls[0] as [
      unknown,
      { topic: string; messageKey: string; aggregateId: number },
    ];
    expect(executor).toBe(trx);
    expect(event.topic).toBe("note_created");
    expect(event.messageKey).toBe("55");
    expect(event.aggregateId).toBe(55);
    const [statusExecutor, statusEvent] = enqueue.mock.calls[1] as [
      unknown,
      { topic: string; messageKey: string; aggregateId: number },
    ];
    expect(statusExecutor).toBe(db);
    expect(statusEvent.topic).toBe("note_status_changed");
    expect(statusEvent.aggregateId).toBe(55);
  });

  // 测试点：补记的 status 事件写失败时，发布请求仍然成功返回笔记。
  // 理由：note_created 已在事务内落库，索引仍会建；此时返回 500 只会诱导用户重复发布。
  it("still returns the note when the follow-up status event fails", async () => {
    const { service, enqueue } = createService({ failStatusEvent: true });

    await expect(
      service.createNote(7, "标题", "正文", null, "PUBLIC", [], []),
    ).resolves.toMatchObject({ id: 55 });
    // 两次尝试都发生了：事务内的 note_created 成功，事务外的 status 事件失败被吞掉。
    expect(enqueue).toHaveBeenCalledTimes(2);
  });
});
