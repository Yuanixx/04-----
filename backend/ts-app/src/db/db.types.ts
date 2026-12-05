/**
 * @file db.types.ts
 * @brief Kysely 数据库表类型定义：全部表的列名与列类型映射。
 * @description 作为 Db 泛型的 schema 来源，为所有 Kysely 查询提供编译期列名校验。列类型须与 migrations/schema.sql 保持一致；新增表/列必须先更新此处，否则查询层无法通过类型检查。
 */
import type { ColumnType, Generated } from "kysely";

/**
 * 与 V1__baseline_schema.sql（含 V1 内 ALTER 追加列）一一对应的 Kysely 类型定义。
 * 时间戳列按 pg 返回类型标注为 Date；NUMERIC/DECIMAL 列由连接层解析为 number
 * （见 db/kysely.ts 的 pgTypeOverrides），与 Java BigDecimal 的 JSON number 契约一致；
 * VECTOR 列以原始文本（如 "[0.1,0.2,...]"）读写。
 */

// 列类型助手：
// Timestamp —— timestamptz 列：读侧固定为 Date（pg 驱动解析），写侧接受 Date|string。
// Vector    —— pgvector 向量列：以原始文本（如 "[0.1,0.2]"）读写，不做结构解析。
// Json      —— json/jsonb 列：读侧 unknown，由业务层自行收窄。
// Numeric   —— NUMERIC/DECIMAL 列：读侧 number（连接层已把字符串转数字），
//              写侧兼容 string|number；精度依赖底层值在安全整数范围内。
type Timestamp = ColumnType<
  Date,
  Date | string | undefined,
  Date | string | undefined
>;
type Vector = ColumnType<string, string, string>;
type Json = ColumnType<unknown, unknown, unknown>;
type Numeric = ColumnType<number, string | number, string | number>;

/** 用户主表（cc_ 前缀沿用历史库表名）；role/status 支撑认证与封禁判断。 */
export interface CcUser {
  id: Generated<number>;
  nickname: string;
  email: string | null;
  phone: string | null;
  password: string;
  avatar_url: string | null;
  bio: string | null;
  gender: string | null;
  role: string;
  status: string;
  created_at: Timestamp;
  updated_at: Timestamp;
  follower_count: number | null;
  following_count: number | null;
  like_count: number | null;
}

/** 图文笔记主表：visibility（公开/私密）与 status 决定可见性，计数列由行为事件回写。 */
export interface Note {
  id: Generated<number>;
  user_id: number;
  title: string;
  content: string | null;
  visibility: string;
  status: string;
  category_id: number | null;
  location_lat: Numeric | null;
  location_lng: Numeric | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  view_count: number | null;
  like_count: number | null;
  comment_count: number | null;
  collect_count: number | null;
  share_count: number | null;
  location_name: string | null;
}

/** 笔记配图：sort_order 决定展示顺序，status 支持软删除。 */
export interface NoteImage {
  id: Generated<number>;
  note_id: number;
  url: string;
  width: number | null;
  height: number | null;
  sort_order: number;
  status: string;
  created_at: Timestamp;
}

/** 笔记-标签关联表（复合键，无独立主键）；tag 列即标签文本。 */
export interface NoteTag {
  note_id: number;
  tag: string;
}

/** 内容分类树：parent_id 自关联构成层级，sort 控制展示顺序。 */
export interface Category {
  id: Generated<number>;
  name: string;
  parent_id: number | null;
  icon: string | null;
  sort: number;
  status: string;
  created_at: Timestamp;
}

/** 点赞关联表（复合主键 user_id+note_id，天然防重复点赞）。 */
export interface UserLike {
  user_id: number;
  note_id: number;
  created_at: Timestamp;
}

/** 收藏关联表：folder_id 可空，为 null 时归入默认收藏夹。 */
export interface UserFavorite {
  user_id: number;
  note_id: number;
  folder_id: number | null;
  created_at: Timestamp;
}

/** 评论表：parent_id 指向直接父评论，root_id 指向楼层根评论（两级楼中楼结构）。 */
export interface Comment {
  id: Generated<number>;
  note_id: number;
  user_id: number;
  content: string;
  parent_id: number | null;
  root_id: number | null;
  status: string;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** 关注关系表：follower 关注 followee，复合主键防重复关注。 */
export interface Follow {
  follower_id: number;
  followee_id: number;
  created_at: Timestamp;
}

/** 站内通知：actor/note 可空，按 type 区分点赞/评论/关注等通知来源。 */
export interface Notification {
  id: Generated<number>;
  user_id: number;
  type: string;
  title: string;
  content: string | null;
  actor_id: number | null;
  note_id: number | null;
  is_read: boolean;
  created_at: Timestamp;
}

/** 审核工单：机审产出 risk_score/ai_result，人审补 reviewer/review_comment。 */
export interface AuditTask {
  id: Generated<number>;
  target_type: string;
  target_id: number;
  status: string;
  risk_score: Numeric | null;
  ai_result: Json | null;
  reviewer_id: number | null;
  review_comment: string | null;
  queue_level: string | null;
  reviewed_at: Timestamp | null;
  created_at: Timestamp;
}

/**
 * 事务性 outbox：业务事务内落一行待投递事件，后台 relay 负责搬到 Kafka。
 * 存在的理由：数据库提交与 broker 投递无法原子，进程在两者之间崩溃会让索引事件永久丢失。
 * status 只允许 PENDING/PUBLISHED/FAILED（FAILED 不再自动重试，留给对账脚本人工重投）。
 */
export interface SearchOutbox {
  id: Generated<number>;
  /** 目标 Kafka topic，如 note_created / note_status_changed。 */
  topic: string;
  /** Kafka 分区 key，同一笔记的事件必须带相同的 key 才能保证分区内有序。 */
  message_key: string;
  /** 聚合根 ID（笔记 ID），供按笔记排查事件轨迹。 */
  aggregate_id: number;
  /** 事件体，jsonb 存储；relay 原样序列化后投递。 */
  payload: Json;
  /** 插入时省略即用 DEFAULT 'PENDING'（Generated 表示写侧可省、读侧是具体字符串）。 */
  status: Generated<string>;
  /** 插入时省略即 0；由 UPDATE 自增，写侧永远不需要给初值。 */
  attempts: Generated<number>;
  /** 下次可投递时间；投递失败后向后推移实现退避，未到期不会被 relay 取出。 */
  available_at: Timestamp;
  created_at: Timestamp;
  published_at: Timestamp | null;
  last_error: string | null;
}

/** 用户处罚记录（禁言/封禁等）：expires_at 可空表示永久处罚。 */
export interface Penalty {
  id: Generated<number>;
  user_id: number;
  type: string;
  reason: string;
  operator_id: number | null;
  expires_at: Timestamp | null;
  created_at: Timestamp;
}

/** 推荐配置变更历史：config 为 jsonb 全量快照，version 递增支持回滚与审计。 */
export interface ConfigHistory {
  id: Generated<number>;
  config_key: string;
  config: Json;
  version: number;
  operator: number | null;
  comment: string | null;
  created_at: Timestamp;
}

/** A/B 实验报告：winner_group/p_value 及样本比例（SR）检验结论。 */
export interface AbTestReports {
  id: Generated<number>;
  experiment_id: string;
  winner_group: string | null;
  p_value: number | null;
  sr_pass: boolean | null;
  sr_expected: number | null;
  sr_actual: number | null;
  recommendation: string | null;
  created_at: Timestamp;
}

/** 模型登记表：版本、评估指标（jsonb）与产物路径，deployed_at 标记上线时间。 */
export interface ModelRegistry {
  id: Generated<number>;
  model_name: string;
  version: string;
  status: string;
  metrics: Json | null;
  artifact_path: string;
  training_job_id: number | null;
  deployed_at: Timestamp | null;
  created_at: Timestamp;
}

/** 训练任务流水：trigger_type 区分定时/手动触发，status 跟踪生命周期。 */
export interface TrainingJob {
  id: Generated<number>;
  model_name: string;
  model_version: string | null;
  status: string;
  trigger_type: string;
  config: Json | null;
  sample_date: ColumnType<Date, string | Date, string | Date>;
  metrics: Json | null;
  model_path: string | null;
  started_at: Timestamp | null;
  finished_at: Timestamp | null;
  error_message: string | null;
  created_at: Timestamp;
}

/** 用户行为埋点（曝光/点击/停留等）：推荐特征与统计的主要数据来源。 */
export interface BehaviorEvent {
  id: Generated<number>;
  user_id: number;
  note_id: number;
  event_type: string;
  scene: string;
  request_id: string | null;
  position: number | null;
  watch_time: number | null;
  dwell_time: number | null;
  device_id: string | null;
  timestamp: Timestamp;
  category_id: number | null;
  author_id: number | null;
}

/** 搜索查询日志：记录 query 文本、来源与点击结果，用于搜索质量分析。 */
export interface SearchQuery {
  id: Generated<number>;
  user_id: number | null;
  query_text: string;
  query_source: string;
  result_count: number | null;
  clicked_note: number | null;
  session_id: string | null;
  timestamp: Timestamp;
}

/** 笔记向量表：embedding 以 pgvector 文本形式存储，dim 记录维度。 */
export interface NoteEmbedding {
  note_id: number;
  model_name: string;
  model_version: string;
  embedding: Vector;
  dim: number;
  created_at: Timestamp;
}

/** 用户向量表：与笔记向量同构，向量召回通道按模型名+版本取用。 */
export interface UserEmbedding {
  user_id: number;
  model_name: string;
  model_version: string;
  embedding: Vector;
  dim: number;
  created_at: Timestamp;
}

/** 用户负反馈（举报/不感兴趣）：reason 可空，推荐侧据此降权。 */
export interface UserFeedback {
  id: Generated<number>;
  user_id: number;
  target_type: string;
  target_id: number;
  reason: string | null;
  created_at: Timestamp;
}

/** 分享记录：share_target 区分分享渠道（微信/链接等）。 */
export interface UserShare {
  user_id: number;
  note_id: number;
  share_target: string;
  created_at: Timestamp;
}

/** 话题主表：聚合同名内容，note_count/view_count 为统计冗余列。 */
export interface Topic {
  id: Generated<number>;
  name: string;
  description: string | null;
  cover_url: string | null;
  note_count: number | null;
  view_count: number | null;
  created_at: Timestamp;
}

/** 笔记-话题关联表（复合键，无独立主键）。 */
export interface NoteTopic {
  note_id: number;
  topic_id: number;
}

/** 收藏夹：is_public 可空，note_count 为统计冗余列。 */
export interface FavoriteFolder {
  id: Generated<number>;
  user_id: number;
  name: string;
  description: string | null;
  cover_url: string | null;
  note_count: number | null;
  is_public: boolean | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** 私信：related_note_id 可空，用于"分享笔记给好友"类消息。 */
export interface UserMessage {
  id: Generated<number>;
  sender_id: number;
  receiver_id: number;
  content: string;
  related_note_id: number | null;
  is_read: boolean | null;
  created_at: Timestamp;
}

/** 用户兴趣标签画像：score 为兴趣权重，由行为事件周期性回写。 */
export interface UserInterestTag {
  user_id: number;
  tag: string;
  score: number;
  updated_at: Timestamp;
}

/** 笔记举报：status 跟踪处理进度，processed_by/at 记录处理人与时间。 */
export interface NoteReport {
  id: Generated<number>;
  user_id: number;
  note_id: number;
  reason: string;
  description: string | null;
  status: string | null;
  processed_by: number | null;
  processed_at: Timestamp | null;
  created_at: Timestamp;
}

/** 笔记相似对（ItemCF/相似推荐用）：similarity 降序即候选顺序，按 model_name 区分来源。 */
export interface NoteSimilarity {
  note_id: number;
  similar_note_id: number;
  similarity: number;
  model_name: string;
  created_at: Timestamp;
}
