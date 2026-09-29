import { describe, expect, it, vi } from "vitest";
import { BusinessException } from "../../common/exceptions/business-exception";
import type { Db } from "../../db/kysely";
import type { KafkaPublisher } from "../../kafka/kafka-publisher";
import type { NoteRow } from "../domain/note";
import type { NoteImageRow } from "../domain/note-image";
import type { NoteImageRepository } from "../repository/note-image.repository";
import type { NoteRepository } from "../repository/note.repository";
import type { NoteTagRepository } from "../repository/note-tag.repository";
import { NoteService } from "./note.service";

/** 笔记行夹具工厂：预填全部非空列的合法默认值，用例只覆盖关心的字段，避免散落魔法对象。 */
function baseNote(partial: Partial<NoteRow>): NoteRow {
  const now = new Date();
  return {
    id: 0,
    user_id: 0,
    title: "title",
    content: null,
    visibility: "PUBLIC",
    status: "PENDING",
    category_id: null,
    location_lat: null,
    location_lng: null,
    created_at: now,
    updated_at: now,
    view_count: null,
    like_count: null,
    comment_count: null,
    collect_count: null,
    share_count: null,
    location_name: null,
    ...partial,
  };
}

/**
 * NoteService 公开读取门禁的单元测试（对应 Java NoteVisibilityTest），
 * 不启动数据库、Redis 或 Kafka。覆盖单条防枚举、列表数据库层过滤和详情关联投影。
 */
describe("NoteService visibility gate", () => {
  // 测试点：匿名读 PRIVATE/PENDING 笔记应返回 NOT_FOUND 而非 403（隐藏存在性防枚举）。
  // 预置：PRIVATE+PENDING 笔记桩；步骤：匿名与作者本人分别读取；
  // 预期：匿名得到 NOT_FOUND BusinessException、作者本人（id=7）正常拿到笔记。
  it("anonymous reader cannot enumerate private or pending note", async () => {
    const privateDraft = baseNote({
      id: 11,
      user_id: 7,
      title: "draft",
      visibility: "PRIVATE",
      status: "PENDING",
    });
    const noteRepository = {
      findById: vi.fn().mockResolvedValue(privateDraft),
    } as unknown as NoteRepository;
    const noteImageRepository = {} as unknown as NoteImageRepository;
    const noteTagRepository = {} as unknown as NoteTagRepository;
    const db = {} as unknown as Db;
    const kafkaPublisher = { send: vi.fn() } as unknown as KafkaPublisher;
    const noteService = new NoteService(
      noteRepository,
      noteImageRepository,
      noteTagRepository,
      db,
      kafkaPublisher,
    );

    await expect(noteService.getVisibleNote(11, null)).rejects.toBeInstanceOf(
      BusinessException,
    );
    await expect(noteService.getVisibleNote(11, null)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(noteService.getVisibleNote(11, 7)).resolves.toBe(privateDraft);
  });

  // 测试点：看他人主页只应走 APPROVED+PUBLIC 的过滤查询，全量方法不得被调用。
  // 预置：过滤查询返回空页；步骤：getVisibleUserNotes(7, 9, 0, 20)；
  // 预期：过滤方法收到 (7,"APPROVED","PUBLIC",0,20)、无过滤的全量方法未被调用
  // （越权边界必须落在 SQL 层）。
  it("another user list only contains approved public notes", async () => {
    const noteRepository = {
      findByUserIdAndStatusAndVisibilityOrderByCreatedAtDesc: vi
        .fn()
        .mockResolvedValue({ rows: [], total: 0 }),
      findByUserIdOrderByCreatedAtDesc: vi.fn(),
    } as unknown as NoteRepository;
    const noteImageRepository = {} as unknown as NoteImageRepository;
    const noteTagRepository = {} as unknown as NoteTagRepository;
    const db = {} as unknown as Db;
    const kafkaPublisher = { send: vi.fn() } as unknown as KafkaPublisher;
    const noteService = new NoteService(
      noteRepository,
      noteImageRepository,
      noteTagRepository,
      db,
      kafkaPublisher,
    );

    await noteService.getVisibleUserNotes(7, 9, 0, 20);

    expect(
      noteRepository.findByUserIdAndStatusAndVisibilityOrderByCreatedAtDesc,
    ).toHaveBeenCalledWith(7, "APPROVED", "PUBLIC", 0, 20);
    expect(
      noteRepository.findByUserIdOrderByCreatedAtDesc,
    ).not.toHaveBeenCalled();
  });

  // 测试点：公开详情应把标题、标签与 UPLOADED 图片一并投影返回。
  // 预置：APPROVED+PUBLIC 笔记 + 单张图片 + 两个标签；
  // 步骤：getVisibleNoteDetail(12, null)；
  // 预期：title/tags/images[0].url 全部正确——门禁通过后关联数据才可见。
  it("public detail contains persisted images and tags", async () => {
    const note = baseNote({
      id: 12,
      user_id: 7,
      title: "published",
      visibility: "PUBLIC",
      status: "APPROVED",
    });
    const image: NoteImageRow = {
      id: 20,
      note_id: 12,
      url: "https://cdn.example/note.webp",
      width: 800,
      height: 600,
      sort_order: 0,
      status: "UPLOADED",
      created_at: new Date(),
    };
    const noteRepository = {
      findById: vi.fn().mockResolvedValue(note),
    } as unknown as NoteRepository;
    const noteImageRepository = {
      findByNoteIdInAndStatusOrderBySortOrderAsc: vi
        .fn()
        .mockResolvedValue([image]),
    } as unknown as NoteImageRepository;
    const noteTagRepository = {
      findTagsByNoteId: vi.fn().mockResolvedValue(["java", "ranking"]),
    } as unknown as NoteTagRepository;
    const db = {} as unknown as Db;
    const kafkaPublisher = { send: vi.fn() } as unknown as KafkaPublisher;
    const noteService = new NoteService(
      noteRepository,
      noteImageRepository,
      noteTagRepository,
      db,
      kafkaPublisher,
    );

    const detail = await noteService.getVisibleNoteDetail(12, null);

    expect(detail.title).toBe("published");
    expect(detail.tags).toEqual(["java", "ranking"]);
    expect(detail.images[0].url).toBe("https://cdn.example/note.webp");
  });
});
