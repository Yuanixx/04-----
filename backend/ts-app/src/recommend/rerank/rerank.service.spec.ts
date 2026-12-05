import { afterEach, describe, expect, it, vi } from "vitest";
import type { RedisClient } from "../../redis/redis.provider";
import { RecommendationConfigService } from "../config/recommendation-config.service";
import type { NoteEntity } from "../repository/note.repository";
import { NoteRepository } from "../repository/note.repository";
import { NoteTagRepository } from "../repository/note-tag.repository";
import type { RankedNote } from "../ranking/ranking.service";
import { SeenFilterService } from "../seen/seen-filter.service";
import { RerankService } from "./rerank.service";

/**
 * 重排最终安全边界与运营插针测试。模拟 Redis 用户画像、数据库笔记快照和运行时配置，
 * 验证不可见内容必被过滤，运营位只插入真实可推荐且未重复的笔记（对应 Java RerankServiceTest）。
 */
describe("RerankServiceTest", () => {
  // 共享夹具：Redis 画像默认空、配置恒返默认值；各用例按需覆写 mock 返回值。
  const smembers = vi.fn(async (): Promise<string[]> => []);
  const redis = {
    smembers,
    hget: vi.fn(async () => null),
    lrange: vi.fn(async () => []),
  } as unknown as RedisClient;
  const findAllById = vi.fn();
  const findById = vi.fn();
  const noteRepository = {
    findAllById,
    findById,
  } as unknown as NoteRepository;
  const noteTagRepository = {
    findByNoteIdIn: vi.fn(async () => []),
  } as unknown as NoteTagRepository;
  const getDouble = vi.fn(
    async (_s: string, _k: string, defaultValue: number) => defaultValue,
  );
  const getInt = vi.fn(
    async (_s: string, _k: string, defaultValue: number) => defaultValue,
  );
  const getLongList = vi.fn(async (): Promise<number[]> => []);
  const getBoolean = vi.fn(
    async (_s: string, _k: string, defaultValue: boolean) => defaultValue,
  );
  const runtimeConfig = {
    getDouble,
    getInt,
    getLongList,
    getBoolean,
  } as unknown as RecommendationConfigService;

  // 共享 mock 会在用例间保留 mockImplementation，逐例恢复默认「返回调用方默认值」。
  afterEach(() => {
    getDouble.mockImplementation(
      async (_s: string, _k: string, defaultValue: number) => defaultValue,
    );
    getInt.mockImplementation(
      async (_s: string, _k: string, defaultValue: number) => defaultValue,
    );
    getBoolean.mockImplementation(
      async (_s: string, _k: string, defaultValue: boolean) => defaultValue,
    );
    getLongList.mockResolvedValue([]);
    findById.mockResolvedValue(null);
    noteTagRepository.findByNoteIdIn.mockResolvedValue([] as never);
  });

  /** 每个用例新建服务实例，避免 mock 状态互相污染。已看过滤器共用同一 Redis 替身：替身没有 call，
   * 能力探测失败后自动走精确 Set 回退，正好覆盖 RedisBloom 缺失时的降级路径。 */
  function createService(): RerankService {
    return new RerankService(
      redis,
      noteRepository,
      noteTagRepository,
      runtimeConfig,
      new SeenFilterService(redis),
    );
  }

  // 测试点：rerank 在终局边界应过滤 PENDING/REJECTED/PRIVATE 笔记。
  // 预置：四条候选对应 APPROVED/PENDING/APPROVED+PRIVATE/REJECTED 四种状态；
  // 步骤：rerank 后检查存活列表；
  // 预期：仅 APPROVED+PUBLIC 的笔记 1 存活——即使通过精排也被资格门禁拦下。
  it("filtersPendingRejectedAndPrivateNotesAtTheFinalBoundary", async () => {
    findAllById.mockResolvedValue([
      note(1, "APPROVED", "PUBLIC"),
      note(2, "PENDING", "PUBLIC"),
      note(3, "APPROVED", "PRIVATE"),
      note(4, "REJECTED", "PUBLIC"),
    ]);
    const ranked: RankedNote[] = [1, 2, 3, 4].map((id) => rankedNote(id));

    const result = await createService().rerank(ranked, 9, "session", 20);

    // 仅 APPROVED+PUBLIC 的笔记 1 存活，其余三条被资格门禁拦下。
    expect(result.map((r) => r.noteId)).toEqual([1]);
  });

  // 测试点：运营置顶应只插入真实存在且可推荐的笔记，且不与自然结果重复。
  // 预置：12 条自然候选 + 置顶 99 真实存在（APPROVED+PUBLIC）；
  // 步骤：rerank 后检查 99 的出现次数与元标记；
  // 预期：恰好出现一次且 meta={pinned:true}，便于前端识别运营位。
  it("insertsOnlyExistingPublicApprovedPinsWithoutDuplicates", async () => {
    findAllById.mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => note(i + 1, "APPROVED", "PUBLIC")),
    );
    // 运营位 99 在数据库中真实存在且可推荐；置顶列表来自运行时配置。
    findById.mockResolvedValue(note(99, "APPROVED", "PUBLIC"));
    getLongList.mockResolvedValue([99]);
    const ranked: RankedNote[] = Array.from({ length: 12 }, (_, i) =>
      rankedNote(i + 1),
    );

    const result = await createService().rerank(ranked, 9, "session", 20);

    // 置顶笔记恰好出现一次且带 pinned 元标记，便于前端识别运营位。
    expect(result.filter((r) => r.noteId === 99)).toHaveLength(1);
    expect(result.filter((r) => r.noteId === 99)[0].meta).toEqual({
      pinned: true,
    });
  });

  // 测试点：批量标签加载应喂给 MMR 多样性选择，使异标签候选提前。
  // 预置：笔记 1/2 共享标签 ai、笔记 3 标签 music，分数随 ID 递减；
  // 步骤：rerank 后检查标签查询方式与选择顺序；
  // 预期：findByNoteIdIn 以 [1,2,3] 一次 IN 查询取回（非逐条）、
  // 选择顺序为 1→3→2（第 2 步 note3 与已选集合杰卡德相似度为 0）。
  it("batchedTagLoadingFeedsMmrDiversification", async () => {
    // 笔记 1/2 共享标签 ai，笔记 3 标签 music；MMR 应把不同标签的 3 提前到 2 之前。
    findAllById.mockResolvedValue([
      note(1, "APPROVED", "PUBLIC"),
      note(2, "APPROVED", "PUBLIC"),
      note(3, "APPROVED", "PUBLIC"),
    ]);
    noteTagRepository.findByNoteIdIn.mockResolvedValue([
      { note_id: 1, tag: "ai" },
      { note_id: 2, tag: "ai" },
      { note_id: 3, tag: "music" },
    ] as never);
    const ranked: RankedNote[] = [1, 2, 3].map((id) => rankedNote(id));

    const result = await createService().rerank(ranked, 9, "session", 20);

    // 标签必须一次 IN 查询取回（而非逐条），随后 MMR 依据标签杰卡德相似度重选。
    expect(noteTagRepository.findByNoteIdIn).toHaveBeenCalledWith([1, 2, 3]);
    // 选择顺序 1→3→2：第 2 步 note3 与已选集合相似度为 0 而 note2 为 1。
    expect(result.map((r) => r.noteId)).toEqual([1, 3, 2]);
  });

  // 测试点：同作者上限应作用于整批结果；作者多样性衰减先压低重复作者的第 2、3…条。
  // 预置：5 条候选全部来自同一作者、类目互不相同；步骤：rerank；
  // 预期：默认衰减 0.75/floor 0.25 + 硬上限 3，只保留前 3 条——衰减让第 4 条分数显著低于
  // 其他作者，硬上限兜底防止单作者刷满整页。
  it("appliesAuthorDiversityDecayAndCapsPerAuthor", async () => {
    // 清空标签夹具：上一用例写入的共享标签会改变 MMR 相似度，干扰本用例的排序前提。
    noteTagRepository.findByNoteIdIn.mockResolvedValue([] as never);
    findAllById.mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => ({
        ...note(i + 1, "APPROVED", "PUBLIC"),
        user_id: 500,
      })),
    );
    const ranked: RankedNote[] = [1, 2, 3, 4, 5].map((id) => rankedNote(id));

    const result = await createService().rerank(ranked, 9, "session", 20);

    expect(result.map((r) => r.noteId)).toEqual([1, 2, 3]);
  });

  // 测试点：作者多样性乘数必须是 X 的 (1-floor)×decay^k+floor。
  // 预置：decay=0.75、floor=0.25；步骤：取 k=0..3；
  // 预期：1 / 0.8125 / 0.671875 / 0.56640625，k=0 不衰减。
  it("computesAuthorDiversityMultiplierLikeX", () => {
    expect(RerankService.authorDiversityMultiplier(0.75, 0.25, 0)).toBeCloseTo(
      1.0,
      8,
    );
    expect(RerankService.authorDiversityMultiplier(0.75, 0.25, 1)).toBeCloseTo(
      0.8125,
      8,
    );
    expect(RerankService.authorDiversityMultiplier(0.75, 0.25, 2)).toBeCloseTo(
      0.671875,
      8,
    );
    expect(RerankService.authorDiversityMultiplier(0.75, 0.25, 3)).toBeCloseTo(
      0.56640625,
      8,
    );
  });

  // 测试点：关注作者候选应按 rerank.inNetworkBoost 加权（X 的 in-network 语义）。
  // 预置：笔记 1 非关注作者分数 0.6，笔记 2 关注作者分数 0.5，boost=2.0；
  // 步骤：rerank；
  // 预期：笔记 2 以 1.0 反超笔记 1 的 0.6（新鲜度同为 1 时）。
  it("boostsInNetworkCandidatesByConfiguredFactor", async () => {
    findAllById.mockResolvedValue([
      note(1, "APPROVED", "PUBLIC"),
      note(2, "APPROVED", "PUBLIC"),
    ]);
    getDouble.mockImplementation(async (_s: string, key: string, fallback: number) =>
      key === "inNetworkBoost" ? 2.0 : fallback,
    );
    const ranked: RankedNote[] = [
      { noteId: 1, finalScore: 0.6, scores: {}, inNetwork: false },
      { noteId: 2, finalScore: 0.5, scores: {}, inNetwork: true },
    ];

    const result = await createService().rerank(ranked, 9, "session", 20);

    expect(result.map((r) => r.noteId)).toEqual([2, 1]);
  });

  // 测试点：同类目上限按最近 5 条已选窗口生效（默认 2 条）。
  // 预置：6 条候选同属类目 77、作者各不相同；步骤：rerank；
  // 预期：只保留前 2 条，其余被类目窗口拦截。
  it("capsSameCategoryWithinTheSlidingWindow", async () => {
    findAllById.mockResolvedValue(
      Array.from({ length: 6 }, (_, i) => ({
        ...note(i + 1, "APPROVED", "PUBLIC"),
        category_id: 77,
        user_id: 900 + i,
      })),
    );
    const ranked: RankedNote[] = [1, 2, 3, 4, 5, 6].map((id) => rankedNote(id));

    const result = await createService().rerank(ranked, 9, "session", 20);

    expect(result.map((r) => r.noteId)).toEqual([1, 2]);
  });

  // 测试点：已读笔记必须在重排阶段被剔除（Redis 已读集合为事实源）。
  // 预置：read_notes 命中笔记 1；步骤：rerank；预期：结果不含 1。
  it("filtersNotesAlreadyReadByTheUser", async () => {
    findAllById.mockResolvedValue([
      note(1, "APPROVED", "PUBLIC"),
      note(2, "APPROVED", "PUBLIC"),
    ]);
    smembers.mockResolvedValueOnce(["1"]);
    const ranked: RankedNote[] = [1, 2].map((id) => rankedNote(id));

    const result = await createService().rerank(ranked, 9, "session", 20);

    expect(result.map((r) => r.noteId)).toEqual([2]);
  });

  // 测试点：新鲜度权重必须是真数学半衰期 0.5^(age/halfLife)。
  // 预置：半衰期 24h；步骤：取 0/24/48/72 小时的权重；
  // 预期：1 / 0.5 / 0.25 / 0.125，负年龄钳为 0。
  it("appliesMathematicalHalfLifeDecay", () => {
    expect(RerankService.freshnessWeight(0, 24)).toBeCloseTo(1.0, 6);
    expect(RerankService.freshnessWeight(24, 24)).toBeCloseTo(0.5, 6);
    expect(RerankService.freshnessWeight(48, 24)).toBeCloseTo(0.25, 6);
    expect(RerankService.freshnessWeight(72, 24)).toBeCloseTo(0.125, 6);
    expect(RerankService.freshnessWeight(-10, 24)).toBeCloseTo(1.0, 6);
  });
});

/** 生成分数随 ID 确定变化的排序候选，便于断言重排位置且无随机输入。 */
function rankedNote(noteId: number): RankedNote {
  return { noteId, finalScore: 1.0 - noteId / 100.0, scores: {} };
}

/** 按指定审核与可见性构造最小笔记快照。 */
function note(id: number, status: string, visibility: string): NoteEntity {
  const now = new Date();
  return {
    id,
    user_id: id + 100,
    title: "note-" + id,
    content: "content",
    status,
    visibility,
    category_id: id,
    created_at: now,
    updated_at: now,
  } as unknown as NoteEntity;
}
