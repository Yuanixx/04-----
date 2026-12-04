/**
 * @file use-feed-state.ts
 * @brief 信息流状态 hook：会话游标与已加载条目的累积。
 * @description 维护 nextCursor 与条目数组；加载更多追加去重后的新条目。
 */
"use client";

import { useEffect, useRef, useState } from "react";
import { mapFeedItems } from "./feed-model";
import type { FeedNote, FeedState } from "./feed-types";

/**
 * 信息流分页状态机 hook（useFeedState）。
 *
 * 页面角色：CategoryFeed 的数据层，管理 preview -> api/mock/cold-start 的来源流转
 * 与 cursor 翻页。
 *
 * 上游：initialNotes（服务端 RSC 注入的预览数据）；@/services/feed 的
 * createSession/getFeed（动态 import 按需分包）。
 * 下游：FeedState 交由 CategoryFeed 渲染；loadMore 被 useProgressiveFeed 哨兵触发。
 *
 * 关键设计决策：
 * - effect 内 cancelled 代次号守卫，StrictMode 双挂载/快速切路由下旧响应作废；
 * - loadingMoreRef 防翻页重入；session/cursor 存 ref 而非 state，避免无谓重渲染；
 * - 按 id 建 Map 合并去重，翻页返回与已有笔记重叠时以后到的 API 数据为准。
 *
 * 特殊约束：业务空结果（cold-start）与网络异常（mock）是不同降级分支，
 * UI 文案不同，禁止合并处理。
 */

/**
 * 用服务端预览立即初始化推荐流，再按 createSession -> getFeed 的依赖顺序刷新。
 *
 * 网络异常与业务空结果语义不同；cancelled 守卫确保旧页面的迟到响应不会覆盖新路由。
 *
 * @param initialNotes - RSC 注入的首屏预览笔记；会被浅拷贝留档，
 *        作为所有降级路径（cold-start/mock）的兜底数据源。
 * @returns FeedState；loading=true 起步，成功转 api、失败转 mock、
 *          空结果转 cold-start。
 * @sideeffect 动态 import feed service 并串行发起 createSession/getFeed 两个请求。
 */
export function useFeedState(initialNotes: readonly FeedNote[]): FeedState {
  // 浅拷贝隔离 props 引用：降级回预览数据时不会与外部共享可变数组。
  const previewRef = useRef<FeedNote[]>(
    initialNotes.map((note) => ({ ...note })),
  );
  // 初始即用预览数据渲染（source=preview），首屏零白屏；hasMore=false：
  // session/cursor 就绪前哨兵触发 loadMore 会被守卫静默拦截。
  const [state, setState] = useState<FeedState>({
    notes: previewRef.current,
    // 会话未建立前没有 sessionId：此时任何曝光都不该上报。
    sessionId: null,
    source: "preview",
    loading: true,
    loadingMore: false,
    hasMore: false,
    loadMore: async () => {},
  });
  // 会话与游标用 ref 保存：高频更新但不参与渲染，避免多余 re-render。
  const sessionRef = useRef<string | null>(null);
  const cursorRef = useRef<string | null>(null);
  // 翻页互斥锁：哨兵可能在加载期间反复进入视口，必须挡住并发请求。
  const loadingMoreRef = useRef(false);

  /**
   * 追加下一页（作为 FeedState.loadMore 对外暴露）。
   * 失败时保留已有列表仅复位 loadingMore，下次哨兵进入可自然重试。
   */
  async function loadMore() {
    // 三重守卫：翻页进行中 / 会话未建立 / 游标缺失时静默忽略。
    if (loadingMoreRef.current || !sessionRef.current || !cursorRef.current)
      return;
    // 快照到局部变量：异步期间 ref 可能被后续流程改写，锁定本次请求语义。
    const sessionId = sessionRef.current;
    const cursor = cursorRef.current;
    loadingMoreRef.current = true;
    setState((current) => ({ ...current, loadingMore: true }));
    try {
      // 动态 import 与首屏 effect 共享同一 chunk，service 不进主包。
      const { feedService } = await import("@/services/feed");
      const response = await feedService.getFeed(sessionId, cursor);
      cursorRef.current = response.nextCursor;
      setState((current) => {
        // 以 id 建 Map 合并：后端翻页偶发重叠时保留新值，同时维持列表顺序稳定。
        const byId = new Map(current.notes.map((note) => [note.id, note]));
        mapFeedItems(response.items).forEach((note) => byId.set(note.id, note));
        return {
          ...current,
          notes: Array.from(byId.values()),
          source: "api",
          loadingMore: false,
          hasMore: response.hasMore,
          loadMore,
        };
      });
    } catch {
      // 翻页失败不清空已有内容——用户已浏览的数据不可因网络抖动丢失。
      setState((current) => ({ ...current, loadingMore: false, loadMore }));
    } finally {
      // 无论成败释放互斥锁，允许下一次哨兵触发重试。
      loadingMoreRef.current = false;
    }
  }

  useEffect(() => {
    // 代次号守卫：cleanup 置 true 后，本代所有迟到响应一律丢弃，
    // 防止 StrictMode 双挂载或快速切路由时旧数据覆盖新页面状态。
    let cancelled = false;

    async function loadFeed() {
      try {
        const { feedService } = await import("@/services/feed");
        // createSession 必须先于 getFeed：会话 id 是推荐接口的前置依赖。
        const session = await feedService.createSession();
        const response = await feedService.getFeed(session.sessionId);
        // setState 前最后校验代次——这是竞态窗口的最终闸门。
        if (cancelled) return;
        sessionRef.current = session.sessionId;
        cursorRef.current = response.nextCursor;

        const notes = mapFeedItems(response.items);
        // 空结果 ≠ 失败：新用户无画像走 cold-start 文案，而非错误兜底。
        setState(
          notes.length > 0
            ? {
                notes,
                sessionId: session.sessionId,
                source: "api",
                loading: false,
                loadingMore: false,
                hasMore: response.hasMore,
                loadMore,
              }
            : {
                notes: previewRef.current,
                sessionId: session.sessionId,
                source: "cold-start",
                loading: false,
                loadingMore: false,
                hasMore: false,
                loadMore,
              },
        );
      } catch {
        // 网络/会话失败：回退预览数据并标记 mock，UI 显示“已切换热门内容”。
        if (!cancelled) {
          setState({
            notes: previewRef.current,
            sessionId: null,
            source: "mock",
            loading: false,
            loadingMore: false,
            hasMore: false,
            loadMore,
          });
        }
      }
    }

    void loadFeed();
    return () => {
      cancelled = true;
    };
    // 空依赖：仅挂载拉取一次；后续增量全部走 loadMore 翻页通道。
  }, []);

  return state;
}
