/**
 * @file fine-feature-input.ts
 * @brief 精排 fine-v2 契约输入：在线快照的字段与缺省值定义。
 * @description 在线 {@code FeatureExtractor} 把 PostgreSQL 笔记/标签/图片与 Redis 统计装配成该结构，
 * 离线 {@code baseline_data.build_fine_feature_frame} 装配出同一结构；两侧都只依赖它计算 450 维扩展。
 * 字段缺失一律回落中性值（计数 0、字符串空串、列表空），禁止在一侧另行推导默认值。
 */

/** 用户侧统计：全量行为计数与近 7 天活跃度。 */
export interface FineUserStats {
  exposure: number;
  click: number;
  like: number;
  collect: number;
  comment: number;
  activityCount: number;
}

/** 笔记侧属性与统计：静态元信息、历史行为计数与作者累计曝光/点击。 */
export interface FineNoteStats {
  categoryId: string;
  authorId: string;
  contentLength: number;
  imageCount: number;
  ageHours: number;
  exposure: number;
  click: number;
  like: number;
  collect: number;
  comment: number;
  authorExposure: number;
  authorClick: number;
  tags: string[];
}

/** 用户在当前笔记类目下的历史曝光/点击，用于类目亲和特征。 */
export interface FineUserCategoryStats {
  exposure: number;
  click: number;
}

/**
 * {@code fine-v2} 精排扩展所需的完整输入快照（不含粗排前 50 维）。
 * 所有字段必填；调用方用中性值表达缺失，构造器不再做二次兜底分支。
 */
export interface FineFeatureInput {
  userId: string;
  noteId: string;
  /** 特征时间（UTC 秒）。<=0 表示缺失，构造器按周一 12:00 处理。 */
  timestampSeconds: number;
  user: FineUserStats;
  userTags: string[];
  userCategory: FineUserCategoryStats;
  note: FineNoteStats;
  /** 最近行为类目，最新在前，最多 5 个。 */
  recentCategories: string[];
}

/** 全冷启动输入：所有计数、长度与列表为空，对应线上完全无画像的新用户/新笔记。 */
export const EMPTY_FINE_INPUT: FineFeatureInput = {
  userId: "",
  noteId: "",
  timestampSeconds: 0,
  user: {
    exposure: 0,
    click: 0,
    like: 0,
    collect: 0,
    comment: 0,
    activityCount: 0,
  },
  userTags: [],
  userCategory: { exposure: 0, click: 0 },
  note: {
    categoryId: "",
    authorId: "",
    contentLength: 0,
    imageCount: 0,
    ageHours: 0,
    exposure: 0,
    click: 0,
    like: 0,
    collect: 0,
    comment: 0,
    authorExposure: 0,
    authorClick: 0,
    tags: [],
  },
  recentCategories: [],
};
