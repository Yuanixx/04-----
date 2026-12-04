/**
 * @file feed-card.tsx
 * @brief 信息流卡片组件：封面、标题、作者与互动数的标准卡片。
 * @description props 为单条 feed 视图模型；整卡可点击进入详情，交互按钮阻止冒泡。
 */
import Image from "next/image";
import Link from "next/link";
import { Heart } from "lucide-react";
import {
  FEED_IMAGE_SIZES,
  formatLikeCount,
  getAvatarColor,
  getSafeCoverSource,
} from "./feed-model";
import type { FeedNote } from "./feed-types";

/**
 * 瀑布流单条笔记卡片（FeedCard）。
 *
 * 页面角色：CategoryFeed masonry 网格的最小单元，同时服务真实笔记与静态预览两种形态。
 *
 * 上游：FeedNote 来自 useProgressiveFeed.visibleNotes（服务端预取或 API 归一化）；
 * 封面兜底与 sizes 常量来自 feed-model。
 * 下游：href 存在时经 Link 进入笔记详情页。
 *
 * 关键设计决策：正式封面走 next/image 优化管线；Picsum 占位图声明 unoptimized
 * 直连加载——外部图再过一遍本地优化器只会增加代理延迟而无收益。
 *
 * 特殊约束：卡片高度完全由 note.imgW/imgH 决定，调用方必须保证两字段有效，
 * 否则瀑布流占位比例失真。
 */

/**
 * 渲染一条瀑布流笔记卡。
 *
 * @param note - 笔记渲染模型；imgW/imgH 驱动封面占位比例，likes 为原始计数。
 * @returns 有 href 时输出 Link（关闭 prefetch），否则输出带“（预览）”
 *          aria-label 的 article；两者共享同一视觉结构。
 * @sideeffect 无；图片为 loading="lazy"，不阻塞首屏。
 */
export function FeedCard({ note }: { note: FeedNote }) {
  // 统一经 feed-model 兜底：coverUrl 为空时回退 Picsum 占位，渲染层无需判空。
  const coverSource = getSafeCoverSource(note);
  // 曝光标记只加在后端推荐产出的卡片上：静态预览没有 position，
  // 不参与视区观测，避免把「服务端注入的占位内容」算进真实曝光。
  // 值为 undefined 时 React 不渲染该属性，选择器也就不会命中。
  const exposureNoteId =
    note.position == null ? undefined : String(note.id);
  const exposurePosition =
    note.position == null ? undefined : String(note.position);
  const content = (
    <>
      <div
        className="discovery-cover relative overflow-hidden bg-gray-100"
        // 用原始像素比内联预留高度：封面未加载前网格高度已确定，防 CLS。
        style={{ aspectRatio: `${note.imgW}/${note.imgH}` }}
      >
        {/* lazy：瀑布流一次渲染几十张卡，视口外图片不抢占首屏带宽。 */}
        <Image
          src={coverSource}
          alt={note.title}
          className="absolute inset-0 size-full object-cover transition duration-200"
          width={note.imgW}
          height={note.imgH}
          sizes={FEED_IMAGE_SIZES}
          unoptimized={coverSource.startsWith("https://picsum.photos/")}
          loading="lazy"
        />
      </div>

      <div className="px-0.5 pb-1 pt-2.5">
        <h3 className="mb-2 line-clamp-2 text-sm font-medium leading-[1.45] text-text-primary">
          {note.title}
        </h3>
        <div className="flex items-center justify-between">
          <FeedAuthor note={note} />
          <span className="ml-2 flex shrink-0 items-center gap-1 text-xs tabular-nums text-text-secondary">
            <Heart
              className="size-3.5 text-accent"
              strokeWidth={1.8}
              aria-hidden="true"
            />
            <span>{formatLikeCount(note.likes)}</span>
          </span>
        </div>
      </div>
    </>
  );
  const className =
    "discovery-card group rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2";

  // prefetch={false}：信息流批量渲染卡片，若放行 Next 预取会形成详情路由请求风暴。
  return note.href ? (
    <Link
      href={note.href}
      prefetch={false}
      className={className}
      data-testid="feed-card"
      data-exposure-note-id={exposureNoteId}
      data-exposure-position={exposurePosition}
    >
      {content}
    </Link>
  ) : (
    // 无 href 的静态预览卡不可跳转，用 article + aria-label 补足语义差异。
    <article
      className={className}
      data-testid="feed-card"
      aria-label={`${note.title}（预览）`}
      data-exposure-note-id={exposureNoteId}
      data-exposure-position={exposurePosition}
    >
      {content}
    </article>
  );
}

/**
 * 作者行：首字母色块头像 + 昵称截断。
 * 头像底色由 getAvatarColor(author) 确定性生成——同一作者颜色恒定，
 * 免去真实头像资源的加载与隐私问题。
 */
function FeedAuthor({ note }: { note: FeedNote }) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      {/* size-5 色块取昵称首字符；min-w-0 让昵称可截断，不挤压右侧点赞数。 */}
      <span
        className="flex size-5 shrink-0 items-center justify-center rounded-full text-[8px] font-bold text-white"
        style={{ backgroundColor: getAvatarColor(note.author) }}
      >
        {note.author[0]}
      </span>
      <span className="truncate text-xs text-text-secondary">
        {note.author}
      </span>
    </div>
  );
}
