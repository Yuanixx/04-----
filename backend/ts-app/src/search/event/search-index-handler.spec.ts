import { CompiledQuery } from "kysely";
import { describe, expect, it, vi } from "vitest";
import { Db } from "../../db/kysely";
import { NoteDocument } from "../domain/note-document";
import { SearchService } from "../service/search.service";
import { SearchDlqSender } from "./search-dlq-sender";
import {
  SearchAcknowledgment,
  SearchIndexHandler,
} from "./search-index-handler";

/**
 * 搜索索引 Kafka 消费边界测试。通过模拟 PostgreSQL、ES、DLQ producer 与手动 ack，
 * 验证可见性转换、索引快照字段以及“DLQ 成功后才确认原消息”的故障语义，
 * 与 Java SearchIndexConsumerTest 一一对应（不连接真实 Kafka）。
 */
describe("SearchIndexHandler", () => {
  type ExecuteQueryMock = (
    compiled: CompiledQuery,
  ) => Promise<{ rows: Record<string, unknown>[] }>;

  function createHandler() {
    // 五个关键协作点的 spy：ES 索引写入、索引删除、SQL 执行、DLQ 发送、手动 ack。
    const indexNote = vi.fn();
    const deleteNote = vi.fn();
    // 默认返回空结果集：模拟“数据库查不到合格笔记”。
    const executeQuery = vi.fn<ExecuteQueryMock>(async () => ({ rows: [] }));
    const send = vi.fn(async () => undefined);
    const acknowledge = vi.fn();
    /**
     * 最小 QueryExecutor mock：compileQuery 按 kysely RawNode 编译规则重建 SQL
     *（片段与 $N 参数占位符拼接），与 PostgreSQL 方言对原始 SQL 的编译结果一致。
     */
    const executor = {
      transformQuery: <T>(node: T): T => node,
      compileQuery: (node: unknown) => {
        const raw = node as { sqlFragments?: string[]; parameters?: unknown[] };
        const fragments = raw.sqlFragments ?? [];
        const unwrap = (p: unknown): unknown =>
          p != null &&
          typeof p === "object" &&
          (p as { kind?: string }).kind === "ValueNode"
            ? (p as { value: unknown }).value
            : p;
        const parameters = (raw.parameters ?? []).map(unwrap);
        let sql = fragments[0] ?? "";
        for (let i = 0; i < parameters.length; i++) {
          sql += `$${i + 1}${fragments[i + 1] ?? ""}`;
        }
        return { sql, parameters, query: node };
      },
      executeQuery,
      stream: async function* () {},
      withPlugins: () => executor,
    };
    // 注入三个 mock 协作者：SearchService、Db（经 getExecutor 暴露 executor）、DLQ sender。
    const handler = new SearchIndexHandler(
      { indexNote, deleteNote } as unknown as SearchService,
      { getExecutor: () => executor } as unknown as Db,
      { send } as SearchDlqSender,
    );
    // 手动 ack 桩：记录 acknowledge 调用次数即可验证 offset 提交时机。
    const ack = { acknowledge } as SearchAcknowledgment;
    return {
      indexNote,
      deleteNote,
      executeQuery,
      send,
      acknowledge,
      handler,
      ack,
    };
  }

  // 测试点：APPROVED 事件在库里查不到合格记录（缺失或非公开）时应删除旧索引文档而非重建。
  // 预置：默认空结果集 mock；步骤：发送 noteId=42 的 APPROVED 事件；
  // 预期：SQL 仅带 noteId 参数且含 APPROVED/PUBLIC 过滤、deleteNote(42) 被调用、
  // indexNote 未被调用、ack 恰一次。
  it("approved but non public or missing note evicts a stale index document", async () => {
    const { indexNote, deleteNote, executeQuery, acknowledge, handler, ack } =
      createHandler();

    await handler.onNoteStatusChanged(
      '{"noteId":42,"status":"APPROVED"}',
      "note_status_changed",
      ack,
    );

    // 断言 SQL 只带 noteId 一个参数，且审核/可见性过滤条件齐全。
    expect(executeQuery).toHaveBeenCalledTimes(1);
    const compiled = executeQuery.mock.calls[0][0] as CompiledQuery;
    expect(compiled.parameters).toEqual([42]);
    expect(compiled.sql).toContain("n.status = 'APPROVED'");
    expect(compiled.sql).toContain("n.visibility = 'PUBLIC'");
    expect(deleteNote).toHaveBeenCalledWith(42);
    expect(indexNote).not.toHaveBeenCalled();
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：APPROVED+PUBLIC 记录存在时索引快照应携带库内统计与 JDBC 时间戳。
  // 预置：主查询返回单行笔记快照（like=12/comment=4/createdAt），标签查询返回两行；
  // 步骤：发送 APPROVED 事件并检查 indexNote 文档；
  // 预期：评论计数子查询只统计 VISIBLE、快照 likeCount/commentCount/createdAt/tags
  // 逐一透传、deleteNote 未被调用、ack 恰一次。
  it("approved public note indexes database counts and jdbc timestamp", async () => {
    const { indexNote, deleteNote, executeQuery, acknowledge, handler, ack } =
      createHandler();
    // 按 SQL 前缀分流：主查询返回单行笔记快照，其余（标签查询）返回两行标签。
    const createdAt = new Date("2026-07-17T08:09:10Z");
    executeQuery.mockImplementation(async (compiled: CompiledQuery) =>
      compiled.sql.startsWith("SELECT n.id")
        ? {
            rows: [
              {
                id: 42,
                title: "ranking truth",
                content: "database-backed search fields",
                user_id: 7,
                category_id: 3,
                status: "APPROVED",
                visibility: "PUBLIC",
                created_at: createdAt,
                like_count: 12,
                comment_count: 4,
                author_name: "author",
              },
            ],
          }
        : { rows: [{ tag: "java" }, { tag: "ranking" }] },
    );

    await handler.onNoteStatusChanged(
      '{"noteId":42,"status":"APPROVED"}',
      "note_status_changed",
      ack,
    );

    // 断言评论计数子查询只统计 VISIBLE 评论，且快照字段逐一透传。
    const noteCompiled = executeQuery.mock.calls[0][0] as CompiledQuery;
    expect(noteCompiled.sql).toContain("c.status = 'VISIBLE'");
    expect(indexNote).toHaveBeenCalledTimes(1);
    const doc = indexNote.mock.calls[0][0] as NoteDocument;
    expect(doc.likeCount).toBe(12);
    expect(doc.commentCount).toBe(4);
    expect(doc.createdAt).toEqual(createdAt);
    expect(doc.tags).toEqual(["java", "ranking"]);
    expect(deleteNote).not.toHaveBeenCalled();
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：数据库故障时应先写 DLQ 并在 broker 确认后才 ack，索引不被误更新。
  // 预置：executeQuery 拒绝（"postgres offline"）；
  // 步骤：发送 APPROVED 事件；
  // 预期：send 落到 search_index_dlq、ack 恰一次、indexNote 未被调用。
  it("database failure is dead lettered before acknowledging", async () => {
    const { indexNote, executeQuery, send, acknowledge, handler, ack } =
      createHandler();
    executeQuery.mockRejectedValue(new Error("postgres offline"));

    await handler.onNoteStatusChanged(
      '{"noteId":42,"status":"APPROVED"}',
      "note_status_changed",
      ack,
    );

    expect(send).toHaveBeenCalledWith("search_index_dlq", expect.any(String));
    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(indexNote).not.toHaveBeenCalled();
  });

  // 测试点：ES 写入失败时同样应落入 DLQ 后 ack，原消息不重投（由重放机制补偿）。
  // 预置：主查询返回合格快照但 indexNote 拒绝；
  // 步骤：发送 APPROVED 事件；
  // 预期：send 到 search_index_dlq、ack 恰一次。
  it("index failure is dead lettered before acknowledging", async () => {
    const { indexNote, executeQuery, send, acknowledge, handler, ack } =
      createHandler();
    executeQuery.mockImplementation(async (compiled: CompiledQuery) =>
      compiled.sql.startsWith("SELECT n.id")
        ? {
            rows: [
              {
                id: 42,
                title: "ranking truth",
                content: "database-backed search fields",
                user_id: 7,
                category_id: 3,
                status: "APPROVED",
                visibility: "PUBLIC",
                created_at: new Date("2026-07-17T08:09:10Z"),
                like_count: 12,
                comment_count: 4,
                author_name: "author",
              },
            ],
          }
        : { rows: [{ tag: "java" }] },
    );
    indexNote.mockRejectedValue(new Error("elasticsearch offline"));

    await handler.onNoteStatusChanged(
      '{"noteId":42,"status":"APPROVED"}',
      "note_status_changed",
      ack,
    );

    expect(send).toHaveBeenCalledWith("search_index_dlq", expect.any(String));
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：REJECTED 状态触发删除但 ES 删除失败时应进 DLQ 后 ack。
  // 预置：deleteNote 拒绝（"elasticsearch offline"）；
  // 步骤：发送 REJECTED 事件；
  // 预期：send 到 search_index_dlq、ack 恰一次。
  it("delete failure is dead lettered before acknowledging", async () => {
    const { deleteNote, send, acknowledge, handler, ack } = createHandler();
    deleteNote.mockRejectedValue(new Error("elasticsearch offline"));

    await handler.onNoteStatusChanged(
      '{"noteId":42,"status":"REJECTED"}',
      "note_status_changed",
      ack,
    );

    expect(send).toHaveBeenCalledWith("search_index_dlq", expect.any(String));
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：未知状态（TYPO）应不执行任何索引操作、直接进 DLQ，防止误删有效文档。
  // 预置：status="TYPO" 的事件；步骤：发送并观察；
  // 预期：deleteNote/indexNote 均未调用、send 到 DLQ、ack 恰一次。
  it("unknown status does not delete and is dead lettered", async () => {
    const { indexNote, deleteNote, send, acknowledge, handler, ack } =
      createHandler();

    await handler.onNoteStatusChanged(
      '{"noteId":42,"status":"TYPO"}',
      "note_status_changed",
      ack,
    );

    expect(deleteNote).not.toHaveBeenCalled();
    expect(indexNote).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith("search_index_dlq", expect.any(String));
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：JSON 解析失败的创建事件应进 DLQ 后正常 ack，不阻塞消费循环。
  // 预置：损坏的消息体 "{"；步骤：onNoteCreated；
  // 预期：send 到 search_index_dlq、ack 恰一次。
  it("malformed created event is dead lettered", async () => {
    const { send, acknowledge, handler, ack } = createHandler();

    await handler.onNoteCreated("{", "note_created", ack);

    expect(send).toHaveBeenCalledWith("search_index_dlq", expect.any(String));
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：DLQ 写入本身失败（broker 不可用）时应异常上抛且不 ack，让 Kafka 重投原消息。
  // 预置：send 拒绝（"kafka offline"）；步骤：发送损坏事件并捕获异常；
  // 预期：reject 消息含 "search index DLQ"、acknowledge 未被调用。
  it("dlq broker failure does not acknowledge original event", async () => {
    const { send, acknowledge, handler, ack } = createHandler();
    send.mockRejectedValue(new Error("kafka offline"));

    await expect(
      handler.onNoteCreated("{", "note_created", ack),
    ).rejects.toThrow("search index DLQ");

    expect(acknowledge).not.toHaveBeenCalled();
  });

  // 测试点：重放 DLQ 中的 note_created 信封应复用核心逻辑建索引，成功后 ack 且不二次入 DLQ。
  // 预置：主查询返回合格快照；步骤：replayFromDlq 携带原始信封；
  // 预期：indexNote 恰一次且 likeCount/commentCount 正确、send 未被调用、ack 恰一次。
  it("replay from dlq re-applies the original created event and acknowledges", async () => {
    const { indexNote, executeQuery, send, acknowledge, handler, ack } =
      createHandler();
    executeQuery.mockImplementation(async (compiled: CompiledQuery) =>
      compiled.sql.startsWith("SELECT n.id")
        ? {
            rows: [
              {
                id: 42,
                title: "ranking truth",
                content: "database-backed search fields",
                user_id: 7,
                category_id: 3,
                status: "APPROVED",
                visibility: "PUBLIC",
                created_at: new Date("2026-07-17T08:09:10Z"),
                like_count: 12,
                comment_count: 4,
                author_name: "author",
              },
            ],
          }
        : { rows: [{ tag: "java" }] },
    );

    await handler.replayFromDlq(
      JSON.stringify({
        originalTopic: "note_created",
        originalMessage: '{"noteId":42}',
        error: "elasticsearch offline",
        timestamp: 1752710000000,
      }),
      "search_index_dlq",
      ack,
    );

    expect(indexNote).toHaveBeenCalledTimes(1);
    const doc = indexNote.mock.calls[0][0] as NoteDocument;
    expect(doc.likeCount).toBe(12);
    expect(doc.commentCount).toBe(4);
    expect(send).not.toHaveBeenCalled();
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：重放 note_status_changed（REJECTED）信封应触发删除并 ack。
  // 预置：空结果集 mock；步骤：replayFromDlq 携带 REJECTED 信封；
  // 预期：deleteNote(42) 被调用、send 未被调用、ack 恰一次。
  it("replay from dlq re-applies the original status event and acknowledges", async () => {
    const { deleteNote, executeQuery, send, acknowledge, handler, ack } =
      createHandler();
    executeQuery.mockImplementation(async () => ({ rows: [] }));

    await handler.replayFromDlq(
      JSON.stringify({
        originalTopic: "note_status_changed",
        originalMessage: '{"noteId":42,"status":"REJECTED"}',
        error: "elasticsearch offline",
        timestamp: 1752710000000,
      }),
      "search_index_dlq",
      ack,
    );

    expect(deleteNote).toHaveBeenCalledWith(42);
    expect(send).not.toHaveBeenCalled();
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：重放失败不应把消息留在原地（那会永久阻塞该分区），而应带尝试计数重新入队后 ack。
  // 预置：executeQuery 拒绝；步骤：replayFromDlq 并捕获；预期：重投到 search_index_dlq、
  // 信封 replayAttempts=1、不写 parked、ack 恰一次、索引未被调用。
  it("replay failure requeues with an incremented attempt counter", async () => {
    const { indexNote, executeQuery, send, acknowledge, handler, ack } =
      createHandler();
    executeQuery.mockRejectedValue(new Error("postgres offline"));

    await handler.replayFromDlq(
      JSON.stringify({
        originalTopic: "note_created",
        originalMessage: '{"noteId":42}',
        replayAttempts: 0,
        error: "postgres offline",
        timestamp: 1752710000000,
      }),
      "search_index_dlq",
      ack,
    );

    expect(indexNote).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("search_index_dlq", expect.any(String));
    const requeued = JSON.parse(
      send.mock.calls[0][1] as string,
    ) as Record<string, unknown>;
    expect(requeued.originalTopic).toBe("note_created");
    expect(requeued.originalMessage).toBe('{"noteId":42}');
    expect(requeued.replayAttempts).toBe(1);
    expect(requeued.parked).toBe(false);
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：连续失败达到上限后应停放到 parked topic 并 ack，彻底让出 DLQ 分区。
  // 预置：信封 replayAttempts=2（下一次即第 3 次）且 executeQuery 拒绝；
  // 预期：只写 search_index_dlq_parked、parked=true、replayAttempts=3、ack 恰一次。
  it("replay failure at the attempt limit parks the message", async () => {
    const { executeQuery, send, acknowledge, handler, ack } = createHandler();
    executeQuery.mockRejectedValue(new Error("postgres offline"));

    await handler.replayFromDlq(
      JSON.stringify({
        originalTopic: "note_status_changed",
        originalMessage: '{"noteId":42,"status":"APPROVED"}',
        replayAttempts: 2,
        error: "postgres offline",
        timestamp: 1752710000000,
      }),
      "search_index_dlq",
      ack,
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      "search_index_dlq_parked",
      expect.any(String),
    );
    const parked = JSON.parse(send.mock.calls[0][1] as string) as Record<
      string,
      unknown
    >;
    expect(parked.parked).toBe(true);
    expect(parked.replayAttempts).toBe(3);
    expect(parked.originalMessage).toBe('{"noteId":42,"status":"APPROVED"}');
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：DLQ 信封本身损坏时也应停放（保留原文），而不是留在分区里无限重投。
  // 预置：信封体 "{"；步骤：replayFromDlq；
  // 预期：写 search_index_dlq_parked、originalMessage 为损坏原文、ack 恰一次。
  it("malformed dlq envelope is parked with the raw payload", async () => {
    const { send, acknowledge, handler, ack } = createHandler();

    await handler.replayFromDlq("{", "search_index_dlq", ack);

    expect(send).toHaveBeenCalledWith(
      "search_index_dlq_parked",
      expect.any(String),
    );
    const parked = JSON.parse(send.mock.calls[0][1] as string) as Record<
      string,
      unknown
    >;
    expect(parked.originalMessage).toBe("{");
    expect(parked.originalTopic).toBe("");
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：信封里的 originalTopic 不受支持时属于永久失败，首次重放即停放并 ack。
  // 预置：originalTopic="like_event" 的信封；预期：写 parked、ack 恰一次。
  it("dlq envelope with unsupported original topic is parked", async () => {
    const { send, acknowledge, handler, ack } = createHandler();

    await handler.replayFromDlq(
      JSON.stringify({
        originalTopic: "like_event",
        originalMessage: '{"noteId":42}',
        replayAttempts: 0,
        error: "wrong topic",
        timestamp: 1752710000000,
      }),
      "search_index_dlq",
      ack,
    );

    expect(send).toHaveBeenCalledWith(
      "search_index_dlq_parked",
      expect.any(String),
    );
    expect(acknowledge).toHaveBeenCalledTimes(1);
  });

  // 测试点：重新入队本身失败（broker 不可用）时不得 ack，否则消息彻底丢失。
  // 预置：send 拒绝（"kafka offline"）；步骤：重放一个必失败的信封；
  // 预期：上抛 "search index DLQ retry"、acknowledge 未被调用。
  it("requeue failure keeps the dlq message unacknowledged", async () => {
    const { send, acknowledge, executeQuery, handler, ack } = createHandler();
    executeQuery.mockRejectedValue(new Error("postgres offline"));
    send.mockRejectedValue(new Error("kafka offline"));

    await expect(
      handler.replayFromDlq(
        JSON.stringify({
          originalTopic: "note_created",
          originalMessage: '{"noteId":42}',
          replayAttempts: 0,
          error: "postgres offline",
          timestamp: 1752710000000,
        }),
        "search_index_dlq",
        ack,
      ),
    ).rejects.toThrow("search index DLQ retry");

    expect(acknowledge).not.toHaveBeenCalled();
  });
});
