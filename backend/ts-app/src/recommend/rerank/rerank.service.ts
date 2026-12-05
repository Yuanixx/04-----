/**
 * @file rerank.service.ts
 * @brief 重排服务：终局资格门禁、MMR 多样性、新鲜度衰减与运营插针。
 * @description 最终安全边界：PENDING/REJECTED/PRIVATE 即使通过精排也被过滤。MMR 按标签杰卡德相似度重选（批量标签加载）；freshnessWeight 是真数学半衰期 0.5^(age/halfLife)；运营位置顶只插入真实存在且可推荐的笔记、去重并带 pinned 元标记。
 */
import { Inject, Injectable } from "@nestjs/common";
import { parseDoubleStrict, parseLongStrict } from "../common/parsers";
import { toErrorMessage } from "../../common/utils/errors";
import type { RedisClient } from "../../redis/redis.provider";
import { REDIS } from "../../redis/redis.provider";
import { RecommendationConfigService } from "../config/recommendation-config.service";
import type { NoteEntity } from "../repository/note.repository";
import { NoteRepository } from "../repository/note.repository";
import { NoteTagRepository } from "../repository/note-tag.repository";
import type { RankedNote } from "../ranking/ranking.service";
import { SeenFilterService } from "../seen/seen-filter.service";

/** 推荐链路最终输出单元：保留笔记 ID、重排后分数和解释性元数据。 */
export interface RerankedNote {
  noteId: number | null;
  score: number;
  meta: Record<string, unknown>;
}

/**
 * 重排服务。先过滤已读及非 APPROVED + PUBLIC 候选，再混合排序分和指数新鲜度；随后对
 * 同作者内容施加 X 式衰减 (1-floor)×decay^k+floor，并用类目/标签相似度做 MMR 选择。
 * 作者硬上限作用于整批结果，类目上限作用于最近 5 个已选候选；关注作者候选可按配置加权。
 * 运营置顶只插入数据库中仍可推荐的笔记。用户偏好 Redis 读取失败时分别回退为空集合或默认尺度。
 */
@Injectable()
export class RerankService {
  private static readonly DEFAULT_MMR_LAMBDA = 0.6;
  /** 同作者第 k 条（从 0 计）的乘数下降为 (1-floor)×decay^k + floor，复刻 X 的 author diversity decay。 */
  private static readonly DEFAULT_AUTHOR_DIVERSITY_DECAY = 0.75;
  private static readonly DEFAULT_AUTHOR_DIVERSITY_FLOOR = 0.25;
  /** 衰减之外仍保留硬上限，作为「一个作者刷满整页」的最终防线；3 条给强内容留出空间。 */
  private static readonly DEFAULT_MAX_SAME_AUTHOR = 3;
  private static readonly DEFAULT_MAX_SAME_CATEGORY = 2;
  private static readonly DEFAULT_IN_NETWORK_BOOST = 1.0;
  private static readonly DEFAULT_OPERATION_EVERY = 10;
  private static readonly APPROVED = "APPROVED";
  private static readonly PUBLIC = "PUBLIC";

  constructor(
    @Inject(REDIS) private readonly redis: RedisClient,
    private readonly noteRepository: NoteRepository,
    private readonly noteTagRepository: NoteTagRepository,
    private readonly runtimeConfig: RecommendationConfigService,
    private readonly seenFilter: SeenFilterService,
  ) {}

  /**
   * 对精排结果执行最终安全过滤与个性化重排：排除已读和不可推荐笔记，屏蔽偏好降权，
   * 以半衰期指数融合新鲜度，再用 MMR、作者/类目上限控制同质内容，最后插入合法运营位。
   */
  async rerank(
    ranked: RankedNote[],
    userId: number | null,
    sessionId: string,
    pageSize: number,
  ): Promise<RerankedNote[]> {
    if (ranked.length === 0) return [];

    // 已看过滤走 SeenFilterService：优先布隆过滤器（跨设备长期记忆），模块不可用时回退精确 Set。
    const noteIds = ranked.map((r) => r.noteId);
    const readNotes = await this.seenFilter.readSeenSubset(
      userId,
      noteIds.filter((id) => id != null),
    );
    const hiddenCats = await this.getHiddenCats(userId);
    const hiddenAuthors = await this.getHiddenAuthors(userId);
    const freshHalfLife = await this.getFreshnessHalfLife(userId);
    const now = Date.now();
    const mmrLambda = this.clamp(
      await this.runtimeConfig.getDouble(
        "rerank",
        "mmrLambda",
        RerankService.DEFAULT_MMR_LAMBDA,
      ),
      0.0,
      1.0,
    );
    const maxSameAuthor = this.positiveConfig(
      await this.runtimeConfig.getInt(
        "rerank",
        "maxSameAuthor",
        RerankService.DEFAULT_MAX_SAME_AUTHOR,
      ),
      RerankService.DEFAULT_MAX_SAME_AUTHOR,
    );
    const maxSameCategory = this.positiveConfig(
      await this.runtimeConfig.getInt(
        "rerank",
        "maxSameCategory",
        RerankService.DEFAULT_MAX_SAME_CATEGORY,
      ),
      RerankService.DEFAULT_MAX_SAME_CATEGORY,
    );
    const authorDiversityEnabled = await this.runtimeConfig.getBoolean(
      "rerank",
      "authorDiversityEnabled",
      true,
    );
    const authorDiversityDecay = this.clamp(
      await this.runtimeConfig.getDouble(
        "rerank",
        "authorDiversityDecay",
        RerankService.DEFAULT_AUTHOR_DIVERSITY_DECAY,
      ),
      0.01,
      1.0,
    );
    const authorDiversityFloor = this.clamp(
      await this.runtimeConfig.getDouble(
        "rerank",
        "authorDiversityFloor",
        RerankService.DEFAULT_AUTHOR_DIVERSITY_FLOOR,
      ),
      0.0,
      1.0,
    );
    const inNetworkBoost = this.clamp(
      await this.runtimeConfig.getDouble(
        "rerank",
        "inNetworkBoost",
        RerankService.DEFAULT_IN_NETWORK_BOOST,
      ),
      0.1,
      5.0,
    );

    const noteMap = new Map<number, NoteEntity>();
    for (const n of await this.noteRepository.findAllById(
      noteIds.filter((id) => id != null),
    )) {
      noteMap.set(n.id, n);
    }
    const tagMap = await this.loadTagsForNotes(
      noteIds.filter((id) => id != null),
    );

    const candidates: ScoredCandidate[] = [];
    for (const r of ranked) {
      if (r.noteId == null || readNotes.has(r.noteId)) continue;
      const n = noteMap.get(r.noteId);
      if (!this.isRecommendable(n)) continue;
      let score = r.finalScore;

      const tags = tagMap.get(r.noteId) ?? new Set<string>();
      const categoryId = n != null && n.category_id != null ? n.category_id : 0;
      // 作者缺失时用负 noteId 占位，避免把一批「未知作者」当成同一个作者一起衰减/限流。
      const authorId =
        n != null && n.user_id != null ? n.user_id : -r.noteId;

      // 屏蔽偏好降权：命中屏蔽类目/作者时分数乘 0.3（与 Java 基线一致）。
      if (hiddenCats.has(categoryId)) score *= 0.3;
      if (hiddenAuthors.has(authorId)) score *= 0.3;

      // 关注作者加权：对应 X 的 in-network 语义；默认 1.0 不改变线上排序，配置后才生效。
      if (r.inNetwork === true && inNetworkBoost !== 1.0) {
        score *= inNetworkBoost;
      }

      if (n != null && n.created_at != null) {
        const ageHours = Math.max(
          0.0,
          (now - n.created_at.getTime()) / 3_600_000.0,
        );
        const fresh = RerankService.freshnessWeight(ageHours, freshHalfLife);
        // 排序分与新鲜度的融合权重 0.7/0.3（与 Java 基线一致）。
        score = score * 0.7 + fresh * 0.3;
      }

      candidates.push({ noteId: r.noteId, score, categoryId, authorId, tags });
    }

    this.applyAuthorDiversity(
      candidates,
      authorDiversityEnabled,
      authorDiversityDecay,
      authorDiversityFloor,
    );

    const mmrSelected = this.mmrSelect(candidates, ranked.length, mmrLambda);
    const fatigueFiltered = this.fatigueWindow(
      mmrSelected,
      maxSameAuthor,
      maxSameCategory,
    );
    const results = await this.insertOperationPins(fatigueFiltered);

    // 多取 10 条作为 MMR/疲劳控制环节的淘汰缓冲，保证返回页大小稳定（与 Java 基线一致）。
    return results.slice(0, pageSize + 10);
  }

  /**
   * X 的作者多样性衰减：按当前分降序统计「该作者是本次第几条」（k 从 0 开始），
   * 第 k 条乘 `(1-floor)×decay^k + floor`。与硬上限不同，强内容的第 3、4 条仍可能
   * 排在弱作者前面；floor 保证曝光不会衰减到 0。
   */
  private applyAuthorDiversity(
    candidates: ScoredCandidate[],
    enabled: boolean,
    decay: number,
    floor: number,
  ): void {
    if (!enabled || candidates.length < 2) {
      return;
    }
    const order = candidates
      .map((_, index) => index)
      .sort((a, b) => {
        const left = candidates[a];
        const right = candidates[b];
        // 下标来自 candidates 自身，守卫仅为满足 noUncheckedIndexedAccess。
        if (left == null || right == null) return 0;
        const diff = right.score - left.score;
        if (diff !== 0) return diff;
        return left.noteId - right.noteId;
      });
    const counts = new Map<number, number>();
    for (const index of order) {
      const candidate = candidates[index];
      // index 来自 candidates 下标，守卫仅为满足 noUncheckedIndexedAccess。
      if (candidate == null) continue;
      const k = counts.get(candidate.authorId) ?? 0;
      candidate.score *=
        RerankService.authorDiversityMultiplier(decay, floor, k);
      counts.set(candidate.authorId, k + 1);
    }
  }

  /** X `diversity_multiplier` 的移植：k=0 返回 1，k 越大越接近 floor。 */
  static authorDiversityMultiplier(
    decay: number,
    floor: number,
    exponent: number,
  ): number {
    return (1.0 - floor) * Math.pow(decay, exponent) + floor;
  }

  private mmrSelect(
    candidates: ScoredCandidate[],
    topK: number,
    mmrLambda: number,
  ): ScoredCandidate[] {
    const selected: ScoredCandidate[] = [];
    const remaining = [...candidates];

    const k = Math.min(topK, candidates.length);
    for (let i = 0; i < k && remaining.length > 0; i++) {
      let best: ScoredCandidate | null = null;
      let bestMm = -Number.MAX_VALUE;
      for (const c of remaining) {
        let maxSim = 0.0;
        for (const s of selected) {
          maxSim = Math.max(maxSim, this.similarity(c, s));
        }
        const mm = mmrLambda * c.score - (1 - mmrLambda) * maxSim;
        if (mm > bestMm) {
          bestMm = mm;
          best = c;
        }
      }
      if (best == null) break;
      remaining.splice(remaining.indexOf(best), 1);
      selected.push(best);
    }
    return selected;
  }

  private similarity(a: ScoredCandidate, b: ScoredCandidate): number {
    if (
      a.categoryId != null &&
      a.categoryId > 0 &&
      a.categoryId === b.categoryId
    )
      return 1.0;
    if (a.tags.size === 0 || b.tags.size === 0) return 0.0;
    let inter = 0;
    for (const tag of a.tags) {
      if (b.tags.has(tag)) inter++;
    }
    const union = new Set([...a.tags, ...b.tags]);
    return union.size === 0 ? 0.0 : inter / union.size;
  }

  private fatigueWindow(
    input: ScoredCandidate[],
    maxSameAuthor: number,
    maxSameCategory: number,
  ): ScoredCandidate[] {
    const out: ScoredCandidate[] = [];
    const authorCount = new Map<number, number>();
    const recentCats: number[] = [];
    for (const c of input) {
      const aCnt = authorCount.get(c.authorId) ?? 0;
      if (aCnt >= maxSameAuthor) continue;
      const cat = c.categoryId;
      const sameCat = recentCats.filter((rc) => rc === cat).length;
      if (sameCat >= maxSameCategory) continue;

      out.push(c);
      authorCount.set(c.authorId, (authorCount.get(c.authorId) ?? 0) + 1);
      recentCats.push(cat);
      // 类目上限只看最近 5 个已选候选，避免历史类目对后续选择过度限制（与 Java 基线一致）。
      if (recentCats.length > 5) recentCats.shift();
    }
    return out;
  }

  private async insertOperationPins(
    candidates: ScoredCandidate[],
  ): Promise<RerankedNote[]> {
    const pins = await this.getOperationPins();
    const candMap = new Map<number, ScoredCandidate>();
    for (const c of candidates) candMap.set(c.noteId, c);

    const results: RerankedNote[] = [];
    const insertedPins = new Set<number>();
    let pinIdx = 0;
    const operationEvery = this.positiveConfig(
      await this.runtimeConfig.getInt(
        "rerank",
        "operationEvery",
        RerankService.DEFAULT_OPERATION_EVERY,
      ),
      RerankService.DEFAULT_OPERATION_EVERY,
    );
    for (let i = 0; i < candidates.length; i++) {
      if (i > 0 && i % operationEvery === 0 && pinIdx < pins.length) {
        const pinId = pins[pinIdx++];
        // pinIdx < pins.length 已保证存在，守卫仅为满足 noUncheckedIndexedAccess。
        if (pinId == null) {
          continue;
        }
        const pinCandidate = candMap.get(pinId);
        if (
          pinCandidate != null ||
          this.isRecommendable(await this.loadNote(pinId))
        ) {
          for (let j = results.length - 1; j >= 0; j--) {
            const existing = results[j];
            // j >= 0 由循环条件保证，守卫仅为满足 noUncheckedIndexedAccess。
            if (existing != null && existing.noteId === pinId) {
              results.splice(j, 1);
            }
          }
          // 置顶分取足够大且有限的 999.0，保证运营位恒定排在普通结果之前（与 Java 基线一致）。
          results.push({ noteId: pinId, score: 999.0, meta: { pinned: true } });
          insertedPins.add(pinId);
        }
      }
      const c = candidates[i];
      // i < candidates.length 由循环条件保证，守卫仅为满足 noUncheckedIndexedAccess。
      if (c != null && !insertedPins.has(c.noteId)) {
        results.push({ noteId: c.noteId, score: c.score, meta: {} });
      }
    }
    return results;
  }

  private async loadNote(noteId: number): Promise<NoteEntity | null> {
    try {
      return await this.noteRepository.findById(noteId);
    } catch {
      return null;
    }
  }

  /** 批量加载候选笔记标签，一次查询避免逐条 N+1；单条失败不影响其余候选。 */
  private async loadTagsForNotes(
    noteIds: number[],
  ): Promise<Map<number, Set<string>>> {
    const tagMap = new Map<number, Set<string>>();
    if (noteIds.length === 0) {
      return tagMap;
    }
    try {
      const rows = await this.noteTagRepository.findByNoteIdIn(noteIds);
      for (const row of rows) {
        let tags = tagMap.get(row.note_id);
        if (tags == null) {
          tags = new Set<string>();
          tagMap.set(row.note_id, tags);
        }
        tags.add(row.tag);
      }
    } catch (err) {
      // 标签读取失败不影响候选参与重排，但要留痕便于定位批量加载问题。
      console.warn("[rerank] tag batch load failed:", toErrorMessage(err));
    }
    return tagMap;
  }

  private isRecommendable(note: NoteEntity | null | undefined): boolean {
    return (
      note != null &&
      note.status === RerankService.APPROVED &&
      note.visibility === RerankService.PUBLIC
    );
  }

  private async getHiddenCats(userId: number | null): Promise<Set<number>> {
    try {
      const members = await this.redis.smembers(
        "user:" + userId + ":hidden_categories",
      );
      return parseLongSet(members);
    } catch {
      return new Set();
    }
  }

  private async getHiddenAuthors(userId: number | null): Promise<Set<number>> {
    try {
      const members = await this.redis.smembers(
        "user:" + userId + ":hidden_authors",
      );
      return parseLongSet(members);
    } catch {
      return new Set();
    }
  }

  /** 返回新鲜度半衰期的小时数。 */
  private async getFreshnessHalfLife(userId: number | null): Promise<number> {
    const configured = await this.runtimeConfig.getDouble(
      "rerank",
      "freshnessHalfLifeHours",
      -1.0,
    );
    if (configured > 0 && Number.isFinite(configured)) {
      return configured;
    }
    try {
      const raw = await this.redis.hget(
        "user:" + userId + ":stats",
        "7d_actions",
      );
      const actions = parseDoubleStrict(raw != null ? String(raw) : "0");
      // 活跃度分档（与 Java 基线一致）：7 天动作 <20 用 24h 半衰期、<200 用 48h、更活跃用 72h。
      if (actions < 20) return 24.0;
      if (actions < 200) return 48.0;
      return 72.0;
    } catch {
      return 48.0;
    }
  }

  private async getOperationPins(): Promise<number[]> {
    const configured = await this.runtimeConfig.getLongList(
      "rerank",
      "operationPins",
    );
    if (configured.length > 0) {
      return configured;
    }
    try {
      const members = await this.redis.lrange("rec:config:operation", 0, -1);
      return [...parseLongSet(members)];
    } catch {
      return [];
    }
  }

  /** 数学半衰期：经过一个 halfLife 权重为 0.5，经过两个为 0.25。 */
  static freshnessWeight(ageHours: number, halfLifeHours: number): number {
    return Math.pow(
      0.5,
      Math.max(0.0, ageHours) / Math.max(1.0, halfLifeHours),
    );
  }

  private positiveConfig(value: number, fallback: number): number {
    return value > 0 ? value : fallback;
  }

  private clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
  }
}

/** MMR 选择阶段的内部只读候选，绑定最终门禁后的物料属性与当前混合分。 */
interface ScoredCandidate {
  noteId: number;
  score: number;
  categoryId: number;
  authorId: number;
  tags: Set<string>;
}

/**
 * 逐成员容错解析 Redis 集合：单个损坏成员不影响其余成员解析，
 * 避免一个脏值把整组偏好清空（与模块内 parseLongStrict 的严格语义区分）。
 */
function parseLongSet(members: string[] | null): Set<number> {
  const result = new Set<number>();
  if (members == null) {
    return result;
  }
  for (const member of members) {
    try {
      result.add(parseLongStrict(member));
    } catch {
      // 跳过损坏成员。
    }
  }
  return result;
}
