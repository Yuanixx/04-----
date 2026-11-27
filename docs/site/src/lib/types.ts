/**
 * @file types.ts
 * @brief 文档站共享类型：章节、流程图与状态数据结构。
 * @description 与 build-data 产物 JSON 结构对齐的类型契约；字段变更须同步生成脚本。
 */
/**
 * 站点领域类型（Domain 层，只读可信类型）。
 *
 * 职责：集中声明门户全部领域模型的形状，是全站类型的唯一事实源。
 * 在门户中的角色：被 site-data 单例与所有组件引用；组件层经它获得
 *                 编译期保障，无需各自重复定义数据形状。
 * 数据来源与消费方：这些类型对应 src/generated/site-data.json 的形状。
 *                 JSON 由 scripts/build-data.ts 在构建期从 docs/ 数据源
 *                 解析产出，所有 unknown 校验、资源上限与数值 clamp 都
 *                 已完成；消费方为全部 React 组件与 lib 工具。
 * 关键设计决策：本文件不承担验证职责，只描述"已校验可信数据"的形状
 *               （Boundary 一次校验原则）；可选字段以 ? 标注，渲染层经
 *               flow-geometry 守卫回落，绝不抛错。
 * 约束：字段改名/删减属破坏性变更，需同步 scripts/build-data.ts 与
 *       schema 版本号；禁止在此引入任何运行时逻辑。
 */

/**
 * 文档实现状态三档计数（✅ 完整 / 🔶 部分 / ⬜ 未实现）。
 * 同一结构复用于单文档统计与全站汇总，语义随宿主不同而不同。
 */
export interface DocStats {
  /** 完整实现条目数（阅读器元信息条显示为 ✅）。 */
  ok: number;
  /** 部分实现条目数（🔶）：有代码/设计但未闭环。 */
  partial: number;
  /** 仅规划未实现条目数（⬜）。 */
  none: number;
}

/**
 * 单篇文档的完整领域模型。
 * 由构建期解析 docs/*.md 产出，是阅读器页、导航、搜索的共同数据源。
 */
export interface DocData {
  /** 仓库内 docs/ 相对路径（含 .md），站内唯一键（findDocByPath 的键）。 */
  path: string;
  /** URL 标识（路径段以 -- 连接），动态路由 /docs/[slug] 的参数。 */
  slug: string;
  /** 展示标题（取自文档一级标题），列表/卡片/翻页导航共用。 */
  title: string;
  /** 所属组 key，关联 groups[].key，决定导航分组与排序归属。 */
  group: string;
  /** 一句话摘要，卡片与列表副文案展示用。 */
  desc: string;
  /** micromark 渲染后的 HTML（含锚点 id 与 /docs/ 内链） */
  html: string;
  /** HTML 去标签纯文本，客户端全文搜索索引用 */
  searchText: string;
  /** 本文档实现状态计数（正文标注项按 ✅/🔶/⬜ 三档汇总）。 */
  stats: DocStats;
}

/**
 * 导航分组（左侧目录的一级条目）。
 * groups 数组顺序即导航顺序；组内文档按路径中文序排序。
 */
export interface DocGroup {
  /** 组唯一标识，documents[].group 反向引用它。 */
  key: string;
  /** 导航展示名。 */
  name: string;
  /** 组类型徽章文案（kindOf() 的取值来源，缺省回落"文档"）。 */
  kind: string;
  /** 组内文档数，导航计数徽章用。 */
  count: number;
}

/**
 * 业务域聚合信息（首页"业务域"版块的数据源）。
 * 按目录维度对文档做二级聚合，与导航组相互独立。
 */
export interface DomainInfo {
  /** 业务域目录名（docs/ 下真实存在的目录）。 */
  dir: string;
  /** 业务域展示名。 */
  name: string;
  /** 域内文档数。 */
  count: number;
  /** 业务域一句话简介。 */
  desc: string;
  /** 域内首篇文档路径，作为进入该域的默认入口链接。 */
  firstDoc: string;
}

/** 流程图提示条的跳转链接。 */
export interface FlowNoticeLink {
  /**
   * 相对路径（构建期形如 ../xx.md）；消费方需归一化为 /docs/slug
   * （去 ../ 前缀、.md 后缀、路径段转 --）。
   */
  href: string;
  /** 链接展示文案。 */
  label: string;
}

/** 流程图上方的注意事项条（图例旁的补充说明）。 */
export interface FlowNotice {
  /** 提示前缀词（如"注意"），加粗展示。 */
  label: string;
  /** 提示正文。 */
  text: string;
  /** 延伸阅读链接（指向相关文档）。 */
  link: FlowNoticeLink;
}

/** 流程图元信息：标题区与可选注记。 */
export interface FlowMeta {
  /** 图题（同时用作 SVG 的 aria-label 前缀）。 */
  title: string;
  /** 副题，补充说明图的口径或范围。 */
  subtitle: string;
  /** 可选状态注记（如"规划中"），区分目标设计与已实现。 */
  status?: string;
  /** 可选注意事项条（含跳转链接）。 */
  notice?: FlowNotice;
  /** 可选产出说明：该流程最终交付物的一句话描述。 */
  output?: string;
}

/**
 * 流程图节点。
 * 坐标字段按 diagram_type 二选一使用：workflow 用 lane/col，
 * dataflow 用 stage/row；渲染层全部经 clamp 守卫后落格。
 */
export interface FlowNode {
  /** 节点唯一 id，edges[].from/to 引用它；重复 id 会互相覆盖中心点缓存。 */
  id: string;
  /** 主标签（渲染截断至 60 字符——SVG 文本不自动换行）。 */
  label: string;
  /** 副标签（截断 80）：存在时盒内改为双行排版。 */
  sublabel?: string;
  /**
   * 节点类型，白名单：backend/database/frontend/messagebus/security，
   * 决定 fn-* 配色类；非法值回落 backend 样式。
   */
  type?: string;
  /** workflow 泳道 id（关联 lanes[].id），定位行号时优先于 row。 */
  lane?: string;
  /** workflow 列号（0 起），决定节点横向落格。 */
  col?: number;
  /** dataflow 阶段列号（0 起），对应 stages[] 下标。 */
  stage?: number;
  /** dataflow 行号（0 起）；workflow 无匹配泳道时作兜底行号。 */
  row?: number;
  /** 构建期附加角标文本（旧 HTML 生成器消费；React 渲染层暂未使用）。 */
  tag?: string;
}

/**
 * 流程图边（连接线）。
 * edges 与 flows 共用本结构；起止节点任一缺失时该边整体跳过不渲染。
 */
export interface FlowEdge {
  /** 起点节点 id。 */
  from: string;
  /** 终点节点 id。 */
  to: string;
  /** 边上文字（截断 36），落在折线中点附近。 */
  label?: string;
  /**
   * 样式变体，白名单：default（实线=当前实现）/ dashed（虚线=异步或
   * 规划）/ emphasis（主链高亮）/ return（回边，走下方绕行）；
   * 非法值回落 default。
   */
  variant?: string;
  /** 期望的出边方位；值为 bottom 时强制触发回边绕行路径。 */
  fromSide?: string;
  /** 期望的入边方位；值为 bottom 时强制触发回边绕行路径。 */
  toSide?: string;
  /**
   * 构建期边分类注记（旧 HTML 生成器的"数据流"图例消费；
   * React 渲染层暂未使用，保留供样式分层扩展）。
   */
  classification?: string;
}

/** workflow 泳道定义（数组顺序即行序）。 */
export interface FlowLane {
  /** 泳道标识，nodes[].lane 与 groups[].lane 引用它。 */
  id: string;
  /** 左侧泳道标题（截断 30）。 */
  label: string;
  /** 预留样式变体（当前渲染层未消费）。 */
  variant?: string;
}

/** dataflow 阶段列头（数组顺序即列序）。 */
export interface FlowStage {
  /** 阶段名，渲染在对应列顶部（截断 40）。 */
  label: string;
}

/** workflow 顶部的阶段分段带（跨列分组标题）。 */
export interface FlowPhase {
  /** 阶段唯一标识（React key 用）。 */
  id: string;
  /** 阶段名（截断 40），居中于跨列区间中点。 */
  label: string;
  /** 起始列号（0 起，clamp 后生效）。 */
  fromCol: number;
  /** 结束列号（0 起，缺省回落 fromCol）。 */
  toCol: number;
}

/** workflow 内的分组高亮框（框住同泳道的连续列区间）。 */
export interface FlowGroup {
  /** 分组唯一标识（React key 用）。 */
  id: string;
  /** 分组名（截断 60），显示在框内左上角。 */
  label: string;
  /** 所在泳道 id；无匹配泳道时该分组整体跳过。 */
  lane?: string;
  /** 起始列号（0 起，缺省 0）。 */
  fromCol?: number;
  /** 结束列号（0 起，缺省回落 fromCol 且不小于它）。 */
  toCol?: number;
  /** 预留样式变体（当前渲染层未消费）。 */
  variant?: string;
}

/**
 * 单张流程图的完整数据（构建期产物，渲染层直接消费的可信形状）。
 * diagram_type 是布局模式判别字段，决定坐标系与各可选段是否生效。
 */
export interface FlowJson {
  /** 数据 schema 版本号，供演进时做兼容判断。 */
  schema_version?: number;
  /**
   * 布局模式：workflow = 泳道×列网格（架构分层视角）；
   * dataflow = 阶段列×自由行（数据流转视角）。
   */
  diagram_type: 'workflow' | 'dataflow';
  /** 图题、副题与可选注记。 */
  meta: FlowMeta;
  /** workflow 泳道定义；dataflow 不使用。 */
  lanes?: FlowLane[];
  /** dataflow 阶段列头；workflow 不使用。 */
  stages?: FlowStage[];
  /** workflow 顶部阶段分段带。 */
  phases?: FlowPhase[];
  /** 分组高亮框列表。 */
  groups?: FlowGroup[];
  /** 主链节点 id 序列（构建期标注；当前渲染层未单独消费）。 */
  mainPath?: string[];
  /** 节点清单（必需段；空数组会渲染出空网格而非报错）。 */
  nodes: FlowNode[];
  /**
   * 边清单（旧字段名）。与 flows 并存于兼容期：
   * 渲染时 flows 非空则优先采用，edges 仅作旧数据兜底。
   */
  edges?: FlowEdge[];
  /** 数据流边（新字段名），语义同 FlowEdge，优先级高于 edges。 */
  flows?: FlowEdge[];
}

/**
 * 顶栏事实条（Ticker）的检查类数字事实。
 * 各字段由构建期从实现状态文档提取，模板拼接为滚动标语。
 */
export interface Facts {
  /** TypeScript 检查通过数（拼接为 "TS x PASSED"）。 */
  ts: string;
  /** Web 检查项状态描述（warn 级展示，提示待收敛项）。 */
  web: string;
  /** ML 训练/评估通过数（拼接为 "ML x PASSED"）。 */
  ml: string;
  /** 规范维度计数（预留字段，当前渲染层未消费）。 */
  specs: string;
}

/** 管线步骤（首页"默认主链"区块的数据源，构建期受控文案）。 */
export interface PipelineStage {
  /** 步骤编号（"01"~"07"），兼作详情面板的重挂 key。 */
  num: string;
  /** 步骤名（如"召回""排序"），ticker 据此定位召回阶段。 */
  name: string;
  /** 步骤标签徽章文案（详情标题旁展示）。 */
  tag: string;
  /** 步骤条上的副标题短句（召回阶段以 " · " 分隔多个召回名，
   *  ticker 的 RECALL PATHS 计数依赖该格式）。 */
  sub: string;
  /** 详情面板的描述段落。 */
  desc: string;
  /** 关联文档路径列表；反查失败的路径在 UI 中静默隐藏。 */
  docs: string[];
}

/** 首页快速入口卡片。 */
export interface QuickDoc {
  /** 目标文档路径（findDocByPath 反查后跳转 /docs/slug）。 */
  path: string;
  /** 入口类型徽章文案。 */
  kind: string;
  /** 卡片标题。 */
  title: string;
  /** 卡片摘要。 */
  desc: string;
}

/** 实现状态分区统计（状态看板按分区展示三档计数）。 */
export interface StatusSection {
  /** 分区名（对应实现状态文档中的章节）。 */
  name: string;
  /** 该分区完整实现条目数（✅）。 */
  ok: number;
  /** 该分区部分实现条目数（🔶）。 */
  partial: number;
  /** 该分区未实现条目数（⬜）。 */
  none: number;
}

/**
 * 站点数据根对象（site-data.json 反序列化后的可信形状）。
 * 由 site-data.ts 以两跳 cast 引入——校验已在构建期完成。
 */
export interface SiteData {
  /** site-data.json 自身的 schema 版本号。 */
  schema: number;
  /** 全量文档清单（阅读器/导航/搜索的共同来源）。 */
  documents: DocData[];
  /** 导航组清单，数组顺序即导航顺序。 */
  groups: DocGroup[];
  /** 业务域聚合清单（首页版块用）。 */
  domains: DomainInfo[];
  /** 流程图映射：key 为文档路径，与 flowOrder 元素一一对应。 */
  flows: Record<string, FlowJson>;
  /** 流程图标签页顺序（docPath 数组），越界由消费方收拢。 */
  flowOrder: string[];
  /** docPath → 标签页展示名；缺项回落路径末段。 */
  flowLabels: Record<string, string>;
  /** 顶栏事实条的检查类数字。 */
  facts: Facts;
  /** 默认主链步骤清单（7 步）。 */
  pipeline: PipelineStage[];
  /** 首页快速入口卡片清单。 */
  quick: QuickDoc[];
  /** 实现状态分区统计。 */
  statusSections: StatusSection[];
  /** 全站实现状态汇总（三分区计数相加）。 */
  statusTotals: DocStats;
  /** 全站规模计数（首页 Hero 数字卡用）。 */
  totals: {
    /** 在线文档总数。 */
    documents: number;
    /** 业务域总数。 */
    domains: number;
    /** 导航组总数。 */
    groups: number;
  };
}
