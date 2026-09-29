/**
 * @file note-document.ts
 * @brief ES 笔记文档类型 NoteDocument：索引 schema 的 TS 映射。
 * @description 字段与索引 mapping 一致：likeCount/commentCount 参与排序、createdAt 为 JDBC 时间戳、tags 数组。非 PUBLIC 文档不允许进入索引（边界在 service 层强制）。
 */
/**
 * Elasticsearch 笔记文档。SearchIndexHandler 在笔记创建/状态事件到达时从数据库生成快照；
 * 当前没有周期性全量重建，因此事件丢失或索引写入失败可能使该文档落后于数据库。
 *
 * 字段映射对应 Java NoteDocument 的注解：
 * - title/content 用 ik_max_word 索引分词、ik_smart 查询分词（mapping 配置，客户端不参与）
 * - authorName/status/visibility 为 keyword；tags 为 keyword 数组（整体匹配一个标签，不分词）
 * - createdAt 为 Date 类型（ES 中序列化为 ISO-8601 字符串）
 * 所有字段可空：对应 Java 的 @Builder 部分构造语义（未设置字段为 null）。
 */
export interface NoteDocument {
  /** 笔记 ID：同时用作 ES 文档 _id（写入时字符串化），是索引与数据库记录的关联键。 */
  id?: number | null;
  /** 笔记标题：mapping 中 ik_max_word 建索引分词 + ik_smart 查询分词，主检索字段。 */
  title?: string | null;
  /** 正文内容：同样走 ik 分词，命中权重低于标题。 */
  content?: string | null;
  /** 作者用户 ID：冗余存储避免检索时二次查库。 */
  userId?: number | null;
  /** 作者昵称快照：LEFT JOIN cc_user 取得，作者改名后旧快照不会自动刷新。 */
  authorName?: string | null;
  /** 分类 ID：keyword 存储，供分类维度过滤。 */
  categoryId?: number | null;
  /** 标签数组：keyword 类型不分词，match 时要求整体等于某个标签值。 */
  tags?: string[];
  /** 审核状态快照（PENDING/APPROVED/REJECTED/DELETED）：keyword 精确匹配。 */
  status?: string | null;
  /** 可见性快照（PUBLIC/PRIVATE）：keyword 精确匹配，搜索只放行 PUBLIC。 */
  visibility?: string | null;
  /** 点赞数快照：消费时点从数据库统计，之后不随互动事件实时更新。 */
  likeCount?: number | null;
  /** 可见评论数快照：同上，仅在笔记事件触发时刷新。 */
  commentCount?: number | null;
  /** 创建时间：ES Date 类型，序列化为 ISO-8601 字符串存储。 */
  createdAt?: Date | null;
  /** 位置信息：Java 版遗留字段，当前链路恒为 null，保留以对齐文档结构。 */
  location?: string | null;
}
