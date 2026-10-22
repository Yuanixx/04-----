/**
 * @file note-model.ts
 * @brief 笔记详情页领域模型：DTO → 视图模型的转换纯函数。
 * @description 把 API 响应映射为组件友好的视图结构（含格式化字段），隔离接口形状变化对组件的影响；无副作用可单测。
 */
import { findMockNote } from "@/lib/mock-notes";
import type { UserProfile } from "@/services/auth";
import type { Comment as ServiceComment } from "@/services/social";
import type { Note as ServiceNote } from "@/services/notes";
import type { NoteAuthor, NoteComment, NoteDetail, RelatedNote } from "./types";

const OFFLINE_AUTHOR: NoteAuthor = {
  id: 101,
  name: "小鹿",
  avatar: "https://picsum.photos/seed/avatar-xiaolu/200/200",
  bio: "热爱生活，喜欢咖啡、摄影和一切美好的事物。梦想是走遍世界的每一个角落。",
  noteCount: 47,
  followerCount: 1280,
};

const OFFLINE_NOTE: NoteDetail = {
  id: 1001,
  title: "周末探店日记 | 藏在巷子里的宝藏咖啡馆",
  content:
    "当前无法连接内容服务，因此没有使用其他笔记冒充这条内容。服务恢复后请重试加载完整正文。",
  images: [
    {
      id: 1,
      url: "https://picsum.photos/seed/cafe-shop-front/800/600",
      width: 800,
      height: 600,
      alt: "咖啡馆门面",
    },
  ],
  author: OFFLINE_AUTHOR,
  status: "APPROVED",
  tags: ["离线内容"],
  createdAt: "2026-07-04T09:30:00Z",
  likeCount: 0,
  commentCount: 0,
};

export const RELATED_NOTES: RelatedNote[] = [
  {
    id: 2001,
    title: "上海 6 月新店合集｜这 5 家值得去",
    cover: "https://picsum.photos/seed/related-shanghai/400/500",
    author: {
      name: "Vicky",
      avatar: "https://picsum.photos/seed/avatar-vicky/200/200",
    },
    likeCount: 2456,
  },
  {
    id: 2002,
    title: "手冲咖啡入门指南｜在家也能冲出好味道",
    cover: "https://picsum.photos/seed/related-pour-over/400/500",
    author: {
      name: "咖啡老张",
      avatar: "https://picsum.photos/seed/avatar-laozhang/200/200",
    },
    likeCount: 1832,
  },
  {
    id: 2003,
    title: "深圳南山｜隐匿在写字楼里的精品咖啡",
    cover: "https://picsum.photos/seed/related-shenzhen/400/500",
    author: {
      name: "南希",
      avatar: "https://picsum.photos/seed/avatar-nancy/200/200",
    },
    likeCount: 967,
  },
  {
    id: 2004,
    title: "咖啡甜品 CP 组合｜秋冬限定菜单大赏",
    cover: "https://picsum.photos/seed/related-dessert/400/500",
    author: {
      name: "甜甜圈",
      avatar: "https://picsum.photos/seed/avatar-ttq/200/200",
    },
    likeCount: 3112,
  },
];

/** 为当前路由构造确定性的离线占位，不拿其他笔记正文冒充目标资源。 */
export function createOfflineNote(id: number): NoteDetail {
  const preview = findMockNote(id);
  const safeId = Number.isFinite(id) && id > 0 ? id : OFFLINE_NOTE.id;
  if (!preview) {
    return {
      ...OFFLINE_NOTE,
      id: safeId,
      title: `笔记 #${safeId}`,
      images: [
        {
          id: 1,
          url: `https://picsum.photos/seed/note-${safeId}/800/600`,
          width: 800,
          height: 600,
          alt: `笔记 #${safeId} 的离线封面`,
        },
      ],
    };
  }

  return {
    ...OFFLINE_NOTE,
    id: preview.id,
    title: preview.title,
    content: `这是「${preview.title}」的离线预览。当前内容服务不可用，为避免展示与卡片不一致的虚假正文，这里只保留可确认的标题、作者和分类信息。服务恢复后将自动显示完整内容。`,
    images: [
      {
        id: 1,
        url: `https://picsum.photos/seed/note${preview.id * 7 + 13}/${preview.imgW * 2}/${preview.imgH * 2}`,
        width: preview.imgW * 2,
        height: preview.imgH * 2,
        alt: preview.title,
      },
    ],
    author: {
      ...OFFLINE_AUTHOR,
      name: preview.author,
      avatar: `https://picsum.photos/seed/avatar-${preview.id}/200/200`,
      bio: `${preview.category}内容创作者`,
    },
    tags: preview.tags,
    likeCount: preview.likes,
  };
}

export function mapServiceNote(note: ServiceNote): NoteDetail {
  const status = ["APPROVED", "PENDING", "REJECTED"].includes(note.status)
    ? (note.status as NoteDetail["status"])
    : "PENDING";
  return {
    id: note.id,
    title: note.title || `笔记 #${note.id}`,
    content: note.content || "",
    images: (note.images || []).map((image) => ({
      id: image.id,
      url: image.url,
      width: image.width || 4,
      height: image.height || 3,
      alt: note.title || `笔记 #${note.id}`,
    })),
    author: {
      id: note.userId,
      name: `用户${note.userId}`,
      avatar: "",
      bio: "",
      noteCount: 0,
      followerCount: 0,
    },
    status,
    tags: note.tags || [],
    createdAt: note.createdAt,
    likeCount: 0,
    commentCount: 0,
  };
}

export function mapProfileAuthor(profile: UserProfile): NoteAuthor {
  return {
    id: profile.id,
    name: profile.nickname,
    avatar: profile.avatarUrl || "",
    bio: profile.bio || "",
    noteCount: 0,
    followerCount: 0,
  };
}

export function mapComment(
  comment: ServiceComment,
  replies: ServiceComment[],
): NoteComment {
  return {
    id: comment.id,
    author: { name: `用户${comment.userId}`, avatar: "" },
    content: comment.content,
    createdAt: comment.createdAt,
    likes: 0,
    replies: replies.map((reply) => ({
      id: reply.id,
      author: { name: `用户${reply.userId}`, avatar: "" },
      content: reply.content,
      createdAt: reply.createdAt,
      likes: 0,
    })),
  };
}
