/**
 * @file feed-item-assembler.ts
 * @brief FeedItem 装配器：把候选 ID 批量聚合为完整条目（作者/封面/点赞/评论数）。
 * @description 全部依赖走批量 IN 查询防 N+1；封面仓库是可降级依赖——读取失败降级为 null 封面而不掩盖已通过可见性检查的条目。作者对象不得泄漏 password 字段（有测试以哨兵值守护）。
 */
import { Injectable } from "@nestjs/common";
import { toErrorMessage } from "../../common/utils/errors";
import type { NoteRow } from "../../note/domain/note";
import { NoteImageRepository } from "../../note/repository/note-image.repository";
import { NoteRepository } from "../../note/repository/note.repository";
import type { RerankedNote } from "../../recommend/rerank/rerank.service";
import { CommentRepository } from "../../social/repository/comment.repository";
import { LikeRepository } from "../../social/repository/like.repository";
import type { User } from "../../user/domain/user";
import { UserRepository } from "../../user/repository/user.repository";
import type { FeedItem } from "./feed.service";

/**
 * Feed 展示项聚合器（对应 Java FeedItemAssembler）。
 * 按页批量读取笔记、作者、封面和互动计数，并在返回前重新校验内容可见性；
 * 仅封面查询允许降级为空，其他事实查询失败时异常继续向上抛出，避免返回部分可信的数据。
 */
@Injectable()
export class FeedItemAssembler {
  private static readonly COVER_IMAGE_STATUS = "UPLOADED";
  private static readonly VISIBLE_COMMENT_STATUS = "VISIBLE";

  constructor(
    private readonly noteRepository: NoteRepository,
    private readonly userRepository: UserRepository,
    private readonly noteImageRepository: NoteImageRepository,
    private readonly likeRepository: LikeRepository,
    private readonly commentRepository: CommentRepository,
  ) {}

  /**
   * 把重排快照的一页组装为接口展示项（对应 Java assemble）。
   * 快照生成后失效、被拒绝或转为私密的笔记会被过滤，因此返回条数可能少于输入页大小，
   * 但调用方仍应按原快照位置推进游标。null noteId 的候选直接跳过。
   */
  async assemble(page: RerankedNote[]): Promise<FeedItem[]> {
    if (page.length === 0) {
      return [];
    }

    const noteIds = page
      .map((note) => note.noteId)
      .filter((id): id is number => id != null);
    const notes = this.indexBy(
      await this.noteRepository.findAllById(noteIds),
      (note) => note.id,
    );
    const userIds = [
      ...new Set(
        [...notes.values()]
          .map((note) => note.user_id)
          .filter((id): id is number => id != null),
      ),
    ];
    const users = this.indexBy(
      await this.userRepository.findAllById(userIds),
      (user) => user.id,
    );
    const covers = await this.loadCovers(noteIds);
    const likeCounts = await this.loadCounts(
      await this.likeRepository.countByNoteIdIn(noteIds),
    );
    const commentCounts = await this.loadCounts(
      await this.commentRepository.countByNoteIdInAndStatus(
        noteIds,
        FeedItemAssembler.VISIBLE_COMMENT_STATUS,
      ),
    );

    const items: FeedItem[] = [];
    for (const rankedNote of page) {
      const noteId = rankedNote.noteId;
      if (noteId == null) {
        continue;
      }
      const note = notes.get(noteId);
      // Session 结果是历史快照，返回前必须以数据库当前状态重新执行内容安全门禁。
      if (note == null || !this.isPubliclyVisible(note)) {
        continue;
      }
      const author = users.get(note.user_id);
      items.push(
        this.toFeedItem(
          noteId,
          rankedNote.score,
          note,
          author,
          covers.get(noteId),
          likeCounts.get(noteId) ?? 0,
          commentCounts.get(noteId) ?? 0,
        ),
      );
    }
    return items;
  }

  private isPubliclyVisible(note: NoteRow | undefined): boolean {
    return (
      note != null && note.status === "APPROVED" && note.visibility === "PUBLIC"
    );
  }

  private toFeedItem(
    noteId: number,
    score: number,
    note: NoteRow,
    author: User | undefined,
    coverUrl: string | undefined,
    likeCount: number,
    commentCount: number,
  ): FeedItem {
    return {
      noteId,
      score,
      title: note.title,
      coverUrl: coverUrl ?? null,
      authorName: author != null ? author.nickname : null,
      authorAvatar: author != null ? author.avatarUrl : null,
      likeCount,
      commentCount,
      category: note.category_id != null ? String(note.category_id) : null,
    };
  }

  /** 封面是展示增强字段；存储异常时记录一次警告并让本页以空封面继续返回。 */
  private async loadCovers(noteIds: number[]): Promise<Map<number, string>> {
    if (noteIds.length === 0) {
      return new Map();
    }
    try {
      const images =
        await this.noteImageRepository.findByNoteIdInAndStatusOrderBySortOrderAsc(
          noteIds,
          FeedItemAssembler.COVER_IMAGE_STATUS,
        );
      const covers = new Map<number, string>();
      for (const image of images) {
        if (!covers.has(image.note_id)) {
          covers.set(image.note_id, image.url);
        }
      }
      return covers;
    } catch (error) {
      console.warn("loadCovers failed:", toErrorMessage(error));
      return new Map();
    }
  }

  /**
   * 把聚合仓库返回的 noteId→count 映射原样接收（对应 Java loadCounts 的 [noteId, count] 行，
   * 但 social 仓库直接返回 Map）；非有限键或值沿用原有 0 语义。
   */
  private loadCounts(counts: Map<number, number>): Map<number, number> {
    if (counts == null || counts.size === 0) {
      return new Map();
    }
    const noteIdToCount = new Map<number, number>();
    for (const [noteId, count] of counts) {
      if (noteId == null || !Number.isFinite(noteId)) {
        continue;
      }
      noteIdToCount.set(noteId, Number.isFinite(count) ? count : 0);
    }
    return noteIdToCount;
  }

  /** 将批量仓库结果按 key 收集为有序 Map，过滤 null 并保留重复 key 的第一条记录。 */
  private indexBy<T, K>(values: T[], keyFunction: (value: T) => K): Map<K, T> {
    const map = new Map<K, T>();
    if (values == null) {
      return map;
    }
    for (const entry of values) {
      if (entry == null) {
        continue;
      }
      const key = keyFunction(entry);
      if (key == null) {
        continue;
      }
      if (!map.has(key)) {
        map.set(key, entry);
      }
    }
    return map;
  }
}
