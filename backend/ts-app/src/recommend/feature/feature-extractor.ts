/**
 * @file feature-extractor.ts
 * @brief 特征抽取器：为候选批量组装粗排/精排统计输入并读取 Redis 实时画像。
 * @description 图片计数与标签严格走批量 IN 查询防 N+1（单条接口零调用有测试守护）；用户画像从 Redis Hash/ZSet 读取，缺失时回退契约默认值。readNoteStats 供排序启发式兜底使用。
 */
import { Inject, Injectable } from "@nestjs/common";
import { toErrorMessage } from "../../common/utils/errors";
import { parseDoubleTolerant, parseLongStrict } from "../common/parsers";
import { DB, type Db } from "../../db/kysely";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import { NoteRepository, type NoteEntity } from "../repository/note.repository";
import { NoteTagRepository } from "../repository/note-tag.repository";
import { NoteImageRepository } from "../repository/note-image.repository";
import {
  COARSE_DIM,
  DEFAULT_MATERIAL_BUCKET,
  DEFAULT_RECENT_CATEGORY_SIMILARITY,
  DEFAULT_TAG_MATCH,
  FINE_DIM,
} from "./feature-definition";
import { CoarseFeatureBuilder } from "./coarse-feature-builder";
import { FineFeatureBuilder } from "./fine-feature-builder";
import type { FineFeatureInput } from "./fine-feature-input";
import type { RecallResult } from "../recall/recall-channel";
import type { CandidateResult } from "../recall/recall-orchestrator";
import type { RankedNote } from "../ranking/ranking.service";

/** 特征抽取支持的三类候选记录：RecallResult / CandidateResult / RankedNote。 */
export type FeatureCandidate = RecallResult | CandidateResult | RankedNote;

/**
 * 在线特征提取入口。粗排前 50 维由 {@code coarse-v1} 构造；精排在其后追加 {@code fine-v2}
 * 的 450 维扩展（用户画像、笔记内容、交叉、行为序列、上下文、统计组合）。
 * 名称、顺序与公式由版本化契约固定，变更契约必须同步离线构造器并重新训练模型。
 *
 * <p>Redis 统计读取失败以及笔记/标签/图片计数读取失败都会回填契约默认值，
 * 不中止整批提取。不受支持的候选类型会被静默忽略，因此公开调用方应只传入已声明的候选记录。
 *
 * <p>与 Java 的差异：无同步 DB 阻塞，全部数据读取为 async；候选类型用结构化字段存在性判断
 * （TS 无运行时 instanceof 记录类型），对已声明候选行为等价。
 */
@Injectable()
export class FeatureExtractor {
  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    private readonly noteRepository: NoteRepository,
    private readonly noteTagRepository: NoteTagRepository,
    private readonly noteImageRepository: NoteImageRepository,
    @Inject(DB) private readonly db: Db,
  ) {}

  /**
   * 为每个受支持的候选构造 50 维粗排向量。Redis、笔记和标签缺失使用契约默认值；
   * 图片计数数据库异常会向上传播。
   */
  async extractCoarseFeatures(
    userId: number | null,
    candidates: readonly FeatureCandidate[],
  ): Promise<Float32Array[]> {
    // 第一步：抽出全部 noteId，供后续按 id 集合批量取数，避免逐候选查询造成 N+1。
    const noteIds = this.extractNoteIds(candidates);
    // 第二步：并行拉齐八类数据（笔记/图片/标签/笔记统计/用户统计/兴趣标签/最近类目/活跃度），
    // 各路读取内部自带降级，失败以空数据兜底而不中断整批。
    const [
      noteMap,
      imageCounts,
      noteTags,
      noteStats,
      userStats,
      userTags,
      recentCats,
      activityCount,
    ] = await this.loadBatchData(userId, noteIds);

    // 第三步：整批共用同一特征时间戳，保证同批候选的小时/周末等时间特征取值一致。
    const featureTime = new Date();
    const isWeekend = this.isWeekend(featureTime);
    const hour = featureTime.getUTCHours();

    const results: Float32Array[] = [];
    // 第四步：逐候选填充；results 与入参 candidates 按下标一一对应，顺序不可打乱。
    for (let i = 0; i < noteIds.length; i++) {
      const noteIdRaw = noteIds[i];
      // 归一化为 number | null：undefined 与 null 同样按缺失处理（与调用方契约一致）。
      const noteId: number | null = noteIdRaw == null ? null : noteIdRaw;
      // 笔记不存在传 undefined：元信息类特征在 fillCoarseFeatures 内回退契约默认值。
      const note = noteId == null ? undefined : noteMap.get(noteId);
      // 统计缺失传空对象：行为计数按 ?? 0 兜底，等价新笔记无历史曝光的场景。
      const stats = noteId == null ? {} : (noteStats.get(noteId) ?? {});
      // 全零初始化：未显式赋值的维度保持 0.0，维度总数由契约常量锁定为 50。
      const featureVector = new Float32Array(COARSE_DIM);
      const candidate = candidates[i];
      // i < candidates.length 由循环条件保证，守卫仅为满足 noUncheckedIndexedAccess。
      if (candidate == null) {
        continue;
      }
      // 填充前 50 维粗排契约；图片数/标签集合缺失时传中性值（0 与空集）而非跳过候选。
      this.fillCoarseFeatures(
        featureVector,
        userId,
        noteId,
        note,
        noteId == null ? 0 : (imageCounts.get(noteId) ?? 0),
        noteId == null ? new Set() : (noteTags.get(noteId) ?? new Set()),
        stats,
        userStats,
        userTags,
        recentCats,
        activityCount,
        isWeekend,
        hour,
        candidate,
      );
      // 与 candidates 保持同序追加，调用方按下标对齐候选与特征向量。
      results.push(featureVector);
    }
    return results;
  }

  /**
   * 构造 500 维 {@code fine-v2} 向量：前 50 维复用粗排契约，后 450 维由在线快照
   * （用户/笔记/作者统计、兴趣标签、笔记标签与元信息、最近行为类目、UTC 时间）计算。
   */
  async extractFineFeatures(
    userId: number | null,
    candidates: readonly FeatureCandidate[],
  ): Promise<Float32Array[]> {
    const noteIds = this.extractNoteIds(candidates);
    // 批量加载与粗排完全同构：精排复用同一份快照，保证两阶段特征口径一致，
    // 也避免粗排之后重复访问 Redis/DB。
    const [
      noteMap,
      imageCounts,
      noteTags,
      noteStats,
      userStats,
      userTags,
      recentCats,
      activityCount,
    ] = await this.loadBatchData(userId, noteIds);

    // 时间上下文与粗排同源：同一请求内两阶段使用一致的小时/周末取值。
    const featureTime = new Date();
    const isWeekend = this.isWeekend(featureTime);
    const hour = featureTime.getUTCHours();
    const timestampSeconds = Math.floor(featureTime.getTime() / 1000);

    const results: Float32Array[] = [];
    // 循环结构与粗排对称，仅目标向量改为 500 维（前 50 维粗排前缀 + 后 450 维精排扩展）。
    for (let i = 0; i < noteIds.length; i++) {
      const noteIdRaw = noteIds[i];
      // 归一化为 number | null：undefined 与 null 同样按缺失处理（与调用方契约一致）。
      const noteId: number | null = noteIdRaw == null ? null : noteIdRaw;
      const note = noteId == null ? undefined : noteMap.get(noteId);
      const stats = noteId == null ? {} : (noteStats.get(noteId) ?? {});
      const imgCount = noteId == null ? 0 : (imageCounts.get(noteId) ?? 0);
      const tags =
        noteId == null ? new Set<string>() : (noteTags.get(noteId) ?? new Set());
      // 500 维缓冲：[0,50) 由 coarse-v1 覆盖，[50,500) 由 fine-v2 扩展填充。
      const featureVector = new Float32Array(FINE_DIM);
      const candidate = candidates[i];
      // i < candidates.length 由循环条件保证，守卫仅为满足 noUncheckedIndexedAccess。
      if (candidate == null) {
        continue;
      }
      // 先写前 50 维粗排前缀（与 coarse-v1 完全一致的公式与顺序）。
      this.fillCoarseFeatures(
        featureVector,
        userId,
        noteId,
        note,
        imgCount,
        tags,
        stats,
        userStats,
        userTags,
        recentCats,
        activityCount,
        isWeekend,
        hour,
        candidate,
      );
      // 再按 fine-v2 契约填充 450 维扩展：同一份批量快照，禁止二次访问 Redis/DB。
      FineFeatureBuilder.fillExtension(
        featureVector,
        this.buildFineInput(
          userId,
          noteId,
          note,
          imgCount,
          tags,
          stats,
          userStats,
          userTags,
          recentCats,
          activityCount,
          timestampSeconds,
        ),
      );
      // 同序追加，保证调用方能按下标把候选与 500 维向量对齐。
      results.push(featureVector);
    }
    return results;
  }

  /**
   * 把已读取的批量快照装配成 {@code fine-v2} 契约输入。
   * 所有缺失字段回落契约中性值（计数 0、字符串空串、列表空），构造器不会再补默认值。
   */
  private buildFineInput(
    userId: number | null,
    noteId: number | null,
    note: NoteEntity | undefined,
    imageCount: number,
    noteTags: Set<string>,
    stats: Record<string, number>,
    userStats: Record<string, number>,
    userTags: Set<string>,
    recentCats: number[],
    activityCount: number,
    timestampSeconds: number,
  ): FineFeatureInput {
    // 类目/作者与粗排同源：缺失时类目为空串（哈希桶落到空键），作者侧统计键回退到 0。
    const catId =
      note != null && note.category_id != null ? note.category_id : 0;
    const hasCategory = note != null && note.category_id != null;
    const hasAuthor = note != null && note.user_id != null;
    const authorId = hasAuthor && note != null ? note.user_id : 0;
    // 作者侧统计两级回退：优先笔记级聚合字段，缺失再查用户画像中的按作者计数。
    const authorExposure =
      stats.author_exposure_count ??
      userStats["author_exposure_" + authorId] ??
      0.0;
    const authorClick =
      stats.author_click_count ?? userStats["author_click_" + authorId] ?? 0.0;
    return {
      userId: userId == null ? "" : String(userId),
      noteId: noteId == null ? "" : String(noteId),
      timestampSeconds,
      user: {
        // 用户级计数来自 behavior/离线 PIT 写入的 user:{id}:stats Hash，缺失按 0 计。
        exposure: userStats.exposure_count ?? 0.0,
        click: userStats.click_count ?? 0.0,
        like: userStats.like_count ?? 0.0,
        collect: userStats.collect_count ?? 0.0,
        comment: userStats.comment_count ?? 0.0,
        activityCount,
      },
      userTags: Array.from(userTags),
      userCategory: {
        exposure: userStats["cat_exposure_" + catId] ?? 0.0,
        click: userStats["cat_click_" + catId] ?? 0.0,
      },
      note: {
        categoryId: hasCategory ? String(catId) : "",
        authorId: hasAuthor ? String(authorId) : "",
        contentLength:
          note != null && note.content != null ? note.content.length : 0,
        imageCount,
        ageHours: this.computeAgeHours(note != null ? note.created_at : null),
        exposure: stats.exposure_count ?? 0.0,
        click: stats.click_count ?? 0.0,
        like: stats.like_count ?? 0.0,
        collect: stats.collect_count ?? 0.0,
        comment: stats.comment_count ?? 0.0,
        authorExposure,
        authorClick,
        tags: Array.from(noteTags),
      },
      // 最近行为类目保持"最新在前"的顺序，重复类目不去重（序列信号）。
      recentCategories: recentCats.map((value) => String(value)),
    };
  }

  /** 粗排与精排共用的批量数据加载，一次取齐笔记、图片、标签、统计与用户画像。 */
  private async loadBatchData(
    userId: number | null,
    noteIds: (number | null)[],
  ): Promise<
    [
      Map<number, NoteEntity>,
      Map<number, number>,
      Map<number, Set<string>>,
      Map<number, Record<string, number>>,
      Record<string, number>,
      Set<string>,
      number[],
      number,
    ]
  > {
    // 八路读取互不依赖，Promise.all 并发执行使总耗时约为最慢一路；
    // 每路内部已各自降级，故这里不会因单点故障 reject。
    const [
      noteMap,
      imageCounts,
      noteTags,
      noteStats,
      userStats,
      userTags,
      recentCats,
      activityCount,
    ] = await Promise.all([
      this.loadNotes(noteIds),
      this.loadImageCounts(noteIds),
      this.loadNoteTags(noteIds),
      this.batchReadNoteStats(noteIds),
      this.readUserStats(userId),
      this.readUserInterestTags(userId),
      this.readRecentCategories(userId, 5),
      this.readUserActivityCount(userId),
    ]);
    return [
      noteMap,
      imageCounts,
      noteTags,
      noteStats,
      userStats,
      userTags,
      recentCats,
      activityCount,
    ];
  }

  private fillCoarseFeatures(
    featureVector: Float32Array,
    userId: number | null,
    noteId: number | null,
    note: NoteEntity | undefined,
    imgCount: number,
    noteTags: Set<string>,
    stats: Record<string, number>,
    userStats: Record<string, number>,
    userTags: Set<string>,
    recentCats: number[],
    activityCount: number,
    isWeekend: boolean,
    hour: number,
    candidate: FeatureCandidate,
  ): void {
    // 笔记侧五类行为计数来自 Redis Hash note:{id}:stats；字段缺失按 0 计，
    // 对应新笔记尚无曝光历史的冷启动场景。
    const exposure = stats.exposure_count ?? 0.0;
    const click = stats.click_count ?? 0.0;
    const like = stats.like_count ?? 0.0;
    const collect = stats.collect_count ?? 0.0;
    const comment = stats.comment_count ?? 0.0;
    // 笔记侧静态属性缺失时的中性兜底：类目 0、作者 0、正文长度 0，
    // 保证缺元信息的候选仍能产出完整 50 维而不是被丢弃。
    const catId =
      note != null && note.category_id != null ? note.category_id : 0;
    const categoryId =
      note != null && note.category_id != null ? String(catId) : "";
    const authorId = note != null && note.user_id != null ? note.user_id : 0;
    const contentLen =
      note != null && note.content != null ? note.content.length : 0;

    // 最近类目相似度取最近 5 个行为类目，与 readRecentCategories 的窗口一致（契约固定）。
    const recentCategorySimilarities: number[] = [];
    // 槽位 k 对应最近第 k+1 个行为类目：命中当前笔记类目记 1.0、未命中记 0.0，
    // 数据不足或脏值记契约默认相似度；槽位数固定为 5 不可变。
    for (let k = 0; k < 5; k++) {
      recentCategorySimilarities.push(
        k < recentCats.length && recentCats[k] != null
          ? recentCats[k] === catId
            ? 1.0
            : 0.0
          : DEFAULT_RECENT_CATEGORY_SIMILARITY,
      );
    }

    // 用户侧兴趣与笔记侧标签的交集规模：任一集合为空直接跳过遍历。
    let matchCount = 0;
    if (noteTags.size > 0 && userTags.size > 0) {
      for (const t of noteTags) if (userTags.has(t)) matchCount++;
    }
    // 标签命中率 = 交集 / 笔记标签数；笔记无标签时用契约默认匹配度兜底。
    const tagSimilarity =
      noteTags.size === 0 ? DEFAULT_TAG_MATCH : matchCount / noteTags.size;
    // 标签相似度复制为 5 个槽位，与 recentCategorySimilarities 的槽位数对齐。
    const tagMatches = new Array<number>(5).fill(tagSimilarity);

    // 无画像数据时的先验 CTR 0.08（契约默认，训练样本的全局均值近似）。
    const globalCtr = userStats.global_ctr ?? 0.08;
    // 作者侧统计两级回退：优先笔记级聚合字段，缺失再查用户画像中的按作者计数，最终归零。
    const authorExposure =
      stats.author_exposure_count ??
      userStats["author_exposure_" + authorId] ??
      0.0;
    const authorClick =
      stats.author_click_count ?? userStats["author_click_" + authorId] ?? 0.0;

    // 组装契约输入：id 统一转字符串供 MD5 哈希；recallScore 经 fround 对齐 float32 精度。
    const input = {
      userId: userId == null ? "" : String(userId),
      noteId: noteId == null ? "" : String(noteId),
      categoryId,
      recallScore: Math.fround(this.extractRecallScore(candidate)),
      userActivityCount: activityCount,
      exposureCount: exposure,
      clickCount: click,
      likeCount: like,
      collectCount: collect,
      commentCount: comment,
      globalCtrPrior: globalCtr,
      authorExposureCount: authorExposure,
      authorClickCount: authorClick,
      ageHours: this.computeAgeHours(note != null ? note.created_at : null),
      userCategoryExposureCount: userStats["cat_exposure_" + catId] ?? 0.0,
      userCategoryClickCount: userStats["cat_click_" + catId] ?? 0.0,
      // 图片数量按 9 张封顶归一化到 0..1（契约固定，超过 9 张不再增加材料分）。
      imageCountBucket:
        note == null ? DEFAULT_MATERIAL_BUCKET : Math.min(1.0, imgCount / 9.0),
      // 正文长度按 2000 字封顶归一化到 0..1（契约固定，长文不再提升内容分）。
      contentLengthBucket:
        note == null
          ? DEFAULT_MATERIAL_BUCKET
          : Math.min(1.0, contentLen / 2000.0),
      hourUtc: hour,
      weekend: isWeekend,
      recentCategorySimilarities,
      tagMatches,
    };
    // 契约构造器产出规范 50 维并整体写入向量头部；精排场景下尾部继续追加身份交叉。
    const canonical = CoarseFeatureBuilder.build(input);
    featureVector.set(canonical, 0);
  }

  // 数据读取与类型转换

  private extractNoteIds(candidates: readonly unknown[]): (number | null)[] {
    const ids: (number | null)[] = [];
    for (const c of candidates) {
      try {
        // TS 运行时无类型信息，用 "in" 探测结构化字段识别三种受支持候选记录。
        if (c != null && typeof c === "object" && "noteId" in c) {
          ids.push((c as { noteId: number | null }).noteId);
        }
      } catch {
        // 不受支持的候选类型不会产生特征；调用方只应传入已声明的三种候选记录。
      }
    }
    return ids;
  }

  private extractRecallScore(c: unknown): number {
    try {
      // 结构化探测 score 字段；fround 与 Java float 强转语义对齐。
      if (c != null && typeof c === "object" && "score" in c) {
        return Math.fround((c as { score: number }).score);
      }
    } catch {
      // 不受支持的候选类型使用契约默认召回分。
    }
    // 默认 0.5 为中性召回分：无法识别来源时不偏向任何通道。
    return 0.5;
  }

  private async loadNotes(
    ids: (number | null)[],
  ): Promise<Map<number, NoteEntity>> {
    // 先去重再查询；空集合短路避免无效 SQL。批量失败降级为空 Map：
    // 全部候选改用契约默认值，笔记元信息缺失不阻断整批特征产出。
    const distinct = this.distinctNoteIds(ids);
    if (distinct.length === 0) return new Map();
    try {
      const rows = await this.noteRepository.findAllById(distinct);
      // 转成 id→实体的 Map，供主循环 O(1) 查找。
      return new Map(rows.map((n) => [n.id, n]));
    } catch (err) {
      console.warn(
        `[feature] note batch load failed for ${distinct.length} ids, using defaults: ${toErrorMessage(err)}`,
      );
      return new Map();
    }
  }

  private async loadImageCounts(
    noteIds: (number | null)[],
  ): Promise<Map<number, number>> {
    const distinct = this.distinctNoteIds(noteIds);
    if (distinct.length === 0) return new Map();
    try {
      // 单条 GROUP BY 聚合查询一次取回全部图片计数，杜绝逐笔记 COUNT 的 N+1。
      const rows = await this.noteImageRepository.countByNoteIdIn(distinct);
      const result = new Map<number, number>();
      for (const row of rows) {
        // Number() 显式转换：驱动可能返回字符串型数值列。
        result.set(Number(row.noteId), Number(row.count));
      }
      return result;
    } catch (err) {
      console.warn(
        `[feature] image count load failed for ${distinct.length} ids, using defaults: ${toErrorMessage(err)}`,
      );
      return new Map();
    }
  }

  private async loadNoteTags(
    noteIds: (number | null)[],
  ): Promise<Map<number, Set<string>>> {
    const distinct = this.distinctNoteIds(noteIds);
    if (distinct.length === 0) return new Map();
    try {
      const rows = await this.noteTagRepository.findByNoteIdIn(distinct);
      // 一行一标签聚合成 noteId→Set，供标签交集特征做 O(1) 命中判断。
      const result = new Map<number, Set<string>>();
      for (const row of rows) {
        // 字段不完整的行直接丢弃，不影响其余标签聚合。
        if (row.note_id != null && row.tag != null) {
          const set = result.get(row.note_id) ?? new Set<string>();
          set.add(row.tag);
          result.set(row.note_id, set);
        }
      }
      return result;
    } catch (err) {
      console.warn(
        `[feature] note tag load failed for ${distinct.length} ids, using defaults: ${toErrorMessage(err)}`,
      );
      return new Map();
    }
  }

  /** 去重并剔除 null，保持首次出现顺序；稳定输入利于下游缓存命中与测试断言。 */
  private distinctNoteIds(noteIds: (number | null)[]): number[] {
    const result: number[] = [];
    const seen = new Set<number>();
    for (const id of noteIds) {
      if (id != null && !seen.has(id)) {
        seen.add(id);
        result.push(id);
      }
    }
    return result;
  }

  /** 读取单篇笔记统计；Redis 不可用或值不可解析时返回空映射，由调用方使用契约默认值。 */
  async readNoteStats(noteId: number | null): Promise<Record<string, number>> {
    if (noteId == null) return {};
    const batch = await this.batchReadNoteStats([noteId]);
    return batch.get(noteId) ?? {};
  }

  private async batchReadNoteStats(
    noteIds: (number | null)[],
  ): Promise<Map<number, Record<string, number>>> {
    const result = new Map<number, Record<string, number>>();
    // 逐条 hgetall：Redis 侧无原生批量 hgetall；单条失败只影响自身，其余照常解析。
    for (const id of noteIds) {
      if (id == null) continue;
      try {
        // key 形如 note:{id}:stats，field 为 exposure_count/click_count 等。
        const raw = await this.redis.hgetall("note:" + id + ":stats");
        const parsed: Record<string, number> = {};
        // 值统一容错解析：脏数据记 0 而不是抛错中断整批。
        for (const [k, v] of Object.entries(raw ?? {})) {
          parsed[k] = parseDoubleTolerant(v);
        }
        result.set(id, parsed);
      } catch (err) {
        console.warn(
          `[feature] note stats read failed for noteId=${id}, using defaults: ${toErrorMessage(err)}`,
        );
        result.set(id, {});
      }
    }
    return result;
  }

  private async readUserStats(
    userId: number | null,
  ): Promise<Record<string, number>> {
    if (userId == null) return {};
    try {
      // 用户级画像 Hash：global_ctr、cat_exposure_{id}、author_click_{id} 等派生键均存于此。
      const raw = await this.redis.hgetall("user:" + userId + ":stats");
      const parsed: Record<string, number> = {};
      for (const [k, v] of Object.entries(raw ?? {})) {
        parsed[k] = parseDoubleTolerant(v);
      }
      return parsed;
    } catch (err) {
      console.warn(
        `[feature] user stats read failed for userId=${userId}, using defaults: ${toErrorMessage(err)}`,
      );
      return {};
    }
  }

  private async readUserInterestTags(
    userId: number | null,
  ): Promise<Set<string>> {
    if (userId == null) return new Set();
    try {
      // ZSet 按兴趣分降序取 Top20 标签名，作为用户兴趣侧的匹配池。
      const tags = await this.redis.zrevrange(
        "user:" + userId + ":tag_interests",
        0,
        19,
      );
      return tags != null ? new Set(tags) : new Set();
    } catch (err) {
      console.warn(
        `[feature] user interest tags read failed for userId=${userId}, using defaults: ${toErrorMessage(err)}`,
      );
      return new Set();
    }
  }

  private async readRecentCategories(
    userId: number | null,
    limit: number,
  ): Promise<number[]> {
    if (userId == null) return [];
    try {
      // List 头部保存最近行为类目（最新在前），截取前 limit 个构成相似度窗口。
      const raw = await this.redis.lrange(
        "user:" + userId + ":recent_cats",
        0,
        limit - 1,
      );
      if (raw == null) return [];
      // 单个元素解析失败按 0 处理，不中断整批类目读取。
      return raw.map((s) => {
        try {
          return parseLongStrict(s);
        } catch {
          return 0;
        }
      });
    } catch (err) {
      console.warn(
        `[feature] recent categories read failed for userId=${userId}, using defaults: ${toErrorMessage(err)}`,
      );
      return [];
    }
  }

  private async readUserActivityCount(userId: number | null): Promise<number> {
    if (userId == null) return 0.0;
    try {
      // 近 7 天动作总数；Math.max 防御上游写入的负值脏数据。
      const count = await this.redis.get("user:" + userId + ":7d_actions");
      return count != null ? Math.max(0.0, parseDoubleTolerant(count)) : 0.0;
    } catch (err) {
      console.warn(
        `[feature] user activity count read failed for userId=${userId}, using defaults: ${toErrorMessage(err)}`,
      );
      return 0.0;
    }
  }

  /** 笔记年龄（小时）：先截断秒再除 3600 对齐 Java 整数除法语义；未来时间戳钳为 0。 */
  private computeAgeHours(createdAt: Date | null | undefined): number {
    if (createdAt == null) return 0.0;
    return Math.max(
      0.0,
      Math.trunc((Date.now() - createdAt.getTime()) / 1000) / 3600.0,
    );
  }

  /** UTC 周日(0)/周六(6) 记为周末；统一 UTC 避免部署机时区影响特征稳定性。 */
  private isWeekend(instant: Date): boolean {
    const dow = instant.getUTCDay();
    return dow === 0 || dow === 6;
  }
}
