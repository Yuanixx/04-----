// GENERATED from src/site.ts — do not edit. Regenerate via scripts/docs/generate_document_data.ts
"use strict";
/* ============ 外部数据形状守卫（生成文件属于不可信输入） ============ */
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}
function isDocData(value) {
    if (!isRecord(value))
        return false;
    return (isNonEmptyString(value.path) &&
        isNonEmptyString(value.title) &&
        isNonEmptyString(value.group) &&
        typeof value.content === 'string' &&
        typeof value.html === 'string');
}
function isFlowJson(value) {
    if (!isRecord(value))
        return false;
    const meta = value.meta;
    if (!isRecord(meta) || !isNonEmptyString(meta.title) || typeof meta.subtitle !== 'string')
        return false;
    if (!Array.isArray(value.nodes))
        return false;
    for (const node of value.nodes) {
        if (!isRecord(node) || !isNonEmptyString(node.id) || !isNonEmptyString(node.label))
            return false;
    }
    return true;
}
function loadDocs() {
    const raw = typeof MOMENT_DOCUMENTS !== 'undefined' ? MOMENT_DOCUMENTS : null;
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const item of raw) {
        if (isDocData(item))
            out.push(item);
    }
    return out;
}
function loadFlows() {
    const raw = typeof FLOW_DIAGRAMS !== 'undefined' ? FLOW_DIAGRAMS : null;
    if (!isRecord(raw))
        return {};
    const out = {};
    for (const key of Object.keys(raw)) {
        if (isNonEmptyString(key) && isFlowJson(raw[key]))
            out[key] = raw[key];
    }
    return out;
}
/* ============ 数值守卫 ============ */
function toFiniteNumber(value, fallback) {
    if (value == null)
        return fallback;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : fallback;
}
function clampInt(value, min, max) {
    if (!Number.isFinite(value))
        return min;
    return Math.min(max, Math.max(min, Math.trunc(value)));
}
/* 外部文本一律清洗：去控制字符、压缩空白、限长。 */
function safeText(value, maxLen) {
    if (value == null)
        return '';
    const s = String(value).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
    return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}
/* ============ DOM 辅助 ============ */
function q(id) {
    const node = document.getElementById(id);
    if (node === null)
        throw new Error('missing element #' + id);
    return node;
}
function el(tag, className, text) {
    const node = document.createElement(tag);
    if (isNonEmptyString(className))
        node.className = className;
    if (text !== undefined)
        node.textContent = text;
    return node;
}
/* ============ 常量 ============ */
const GROUP_ORDER = ['00-总览', '01-项目手册', '02-系统架构', '04-设计规范', '05-调研资料'];
const GROUP_META = {
    '00-总览': { name: '项目控制台', blurb: '项目方向、状态、任务与启动', kind: '总览', color: 'var(--ink)' },
    '01-项目手册': { name: '运行手册', blurb: '启动、状态、验收与维护规则', kind: '手册', color: 'var(--accent)' },
    '02-系统架构': { name: '系统架构', blurb: '当前真实调用链与架构决策', kind: '架构', color: 'var(--green)' },
    '04-设计规范': { name: '目标设计', blurb: '9 个业务域的目标设计，不代表已实现', kind: '设计', color: 'var(--blue)' },
    '05-调研资料': { name: '调研资料', blurb: '产品、组件、视觉与数据调研', kind: '调研', color: 'var(--gold)' },
};
const DOMAIN_META = [
    { dir: '01-用户域', name: '用户域', en: 'User · Role · Profile · Session', desc: '注册、登录、JWT 会话与用户资料。', color: 'var(--blue)' },
    { dir: '02-内容域', name: '内容域', en: 'Note · Image · Tag · Category', desc: '笔记、九图、标签、分类与审核联动。', color: 'var(--green)' },
    { dir: '03-社交域', name: '社交域', en: 'Like · Follow · Comment · Notification', desc: '点赞、关注、评论树与通知。', color: 'var(--purple)' },
    { dir: '04-Feed域', name: 'Feed 域', en: 'Session · Exposure · Cursor · Cache', desc: '会话、曝光、游标与快照缓存。', color: 'var(--accent)' },
    { dir: '05-推荐域', name: '推荐域', en: 'Recall · Rank · ReRank · A/B · Serving', desc: '召回、排序、重排、冷启动、A/B 与在线推理。', color: 'var(--red)' },
    { dir: '06-搜索域', name: '搜索域', en: 'Query · Index · Suggest · Ranking', desc: '查询理解、索引、建议与排序。', color: '#3a7d8a' },
    { dir: '07-审核域', name: '审核域', en: 'Text · Image · Audit Flow', desc: '文本、图片与人工审核流程。', color: 'var(--gold)' },
    { dir: '08-运营域', name: '运营域', en: 'Dashboard · Config · Experiment', desc: '看板、配置管理与实验。', color: '#6f8f29' },
    { dir: '09-机器学习域', name: '机器学习域', en: 'Feature · Training · Serving Lifecycle', desc: '特征、训练与模型上线生命周期。', color: '#0f8a8a' },
];
const DOC_META = {
    'README.md': { t: 'Moment 项目控制台', d: '项目方向、当前状态、唯一主任务与启动方式。' },
    '01-项目手册/README.md': { t: '项目手册', d: '手册索引：任务优先级与维护规则。' },
    '01-项目手册/01-快速开始.md': { t: '快速开始', d: '环境变量、Docker、Web/Admin 启动与常见故障。' },
    '01-项目手册/02-实现状态.md': { t: '实现状态', d: '逐项核对已完成、基线、未实现；完成度的唯一事实源。' },
    '01-项目手册/03-验收矩阵.md': { t: '验收矩阵', d: '全部门禁命令、日期与带日期的证据快照。' },
    '01-项目手册/04-数据库迁移.md': { t: '数据库迁移', d: 'V1-V4 迁移契约、升级顺序、检查与故障处理。' },
    '01-项目手册/05-前端端到端测试.md': { t: '前端 E2E', d: 'desktop/mobile Chrome 与 mobile WebKit 运行说明。' },
    '01-项目手册/06-代码注释规范.md': { t: '源码注释规范', d: '局部不变量与跨模块设计说明分别写在哪里。' },
    '02-系统架构/README.md': { t: '当前架构', d: '架构文档入口。' },
    '02-系统架构/01-系统总览.md': { t: '系统总览', d: '当前架构、8 个业务闭环、模块边界与已知边界。' },
    '02-系统架构/02-认证流程.md': { t: '认证闭环', d: '注册/登录 → JWT → refresh 轮换 → RBAC。' },
    '02-系统架构/03-笔记发布流程.md': { t: '内容闭环', d: '图片上传、发布、审核与事件分发。' },
    '02-系统架构/04-Feed推荐流程.md': { t: 'Feed 推荐流程', d: 'Session 快照 → 七路召回 → 排序 → 重排 → 游标分页。' },
    '02-系统架构/05-社交流程.md': { t: '社交闭环', d: '点赞、评论树、关注的事实源与事件同步。' },
    '02-系统架构/06-搜索流程.md': { t: '搜索闭环', d: 'PostgreSQL 默认搜索与 ES 适配器现状。' },
    '02-系统架构/07-运营流程.md': { t: '审核与运营闭环', d: '审核队列、配置版本/回滚与看板。' },
    '02-系统架构/08-训练管道.md': { t: '训练与模型交付', d: 'canonical 数据 → 训练 → MLflow/DVC → serving。' },
    '02-系统架构/09-架构决策-后端语言.md': { t: 'ADR-001 后端语言', d: '后端语言收敛决策与依据。' },
    '04-设计规范/README.md': { t: '设计规范索引', d: '9 个业务域目标设计入口与阅读口径。' },
    '04-设计规范/01-用户域/01-认证.md': { t: '认证', d: '注册、登录、JWT 与会话状态机。' },
    '04-设计规范/01-用户域/02-用户资料.md': { t: '用户资料', d: 'Profile、角色与资料模型。' },
    '04-设计规范/02-内容域/01-发布.md': { t: '发布', d: '笔记创建、九图、标签与审核联动。' },
    '04-设计规范/02-内容域/02-存储.md': { t: '存储', d: '图片与媒体存储、生命周期。' },
    '04-设计规范/02-内容域/03-分类标签.md': { t: '分类与标签', d: '类目体系与标签设计。' },
    '04-设计规范/03-社交域/01-点赞.md': { t: '点赞', d: 'like 状态机与计数一致性。' },
    '04-设计规范/03-社交域/02-关注.md': { t: '关注', d: 'follow 关系与关注流。' },
    '04-设计规范/03-社交域/03-评论.md': { t: '评论', d: '评论树与回复规则。' },
    '04-设计规范/03-社交域/04-通知.md': { t: '通知', d: '通知聚合与投递规划。' },
    '04-设计规范/04-Feed域/01-会话.md': { t: 'Feed 会话', d: 'session、游标与刷新语义。' },
    '04-设计规范/04-Feed域/02-曝光.md': { t: '曝光', d: '可视区域曝光事件与行为归因。' },
    '04-设计规范/04-Feed域/03-缓存.md': { t: 'Feed 缓存', d: '快照缓存与一致性。' },
    '04-设计规范/05-推荐域/01-召回.md': { t: '召回', d: '多路候选生成与合并。' },
    '04-设计规范/05-推荐域/02-排序.md': { t: '排序', d: '粗排/精排特征与模型。' },
    '04-设计规范/05-推荐域/03-重排.md': { t: '重排', d: 'MMR、疲劳度与运营插入。' },
    '04-设计规范/05-推荐域/04-冷启动.md': { t: '冷启动', d: '无历史用户/物料策略。' },
    '04-设计规范/05-推荐域/05-A-B测试.md': { t: 'A/B 测试', d: '分桶、实验与显著性。' },
    '04-设计规范/05-推荐域/06-在线推理.md': { t: '在线推理', d: 'serving 契约与确定性降级。' },
    '04-设计规范/06-搜索域/01-查询理解.md': { t: '查询理解', d: '分词、意图与纠错规划。' },
    '04-设计规范/06-搜索域/02-索引.md': { t: '索引', d: '文档索引与更新机制。' },
    '04-设计规范/06-搜索域/03-搜索建议.md': { t: '搜索建议', d: '联想词与补全。' },
    '04-设计规范/06-搜索域/04-排序.md': { t: '搜索排序', d: '相关性排序与 LTR 规划。' },
    '04-设计规范/07-审核域/01-文本审核.md': { t: '文本审核', d: '文本风险检测设计。' },
    '04-设计规范/07-审核域/02-图片审核.md': { t: '图片审核', d: '图像风险检测设计。' },
    '04-设计规范/07-审核域/03-审核流程.md': { t: '审核流程', d: '任务、并发与状态流转。' },
    '04-设计规范/08-运营域/01-运营看板.md': { t: '运营看板', d: '指标看板与报表设计。' },
    '04-设计规范/08-运营域/02-配置管理.md': { t: '配置管理', d: '配置版本、历史与回滚。' },
    '04-设计规范/09-机器学习域/01-特征工程.md': { t: '特征工程', d: '特征契约与特征存储。' },
    '04-设计规范/09-机器学习域/02-模型训练.md': { t: '模型训练', d: '训练管线与离线评估。' },
    '04-设计规范/09-机器学习域/03-模型上线.md': { t: '模型上线', d: '发布、shadow/canary 与回滚。' },
    '05-调研资料/README.md': { t: '调研与参考', d: '调研资料索引。' },
    '05-调研资料/01-产品行为/01-交互行为.md': { t: '交互行为', d: 'Moment 用户交互习惯梳理。' },
    '05-调研资料/01-产品行为/02-页面拓扑.md': { t: '页面拓扑', d: '发现页信息架构。' },
    '05-调研资料/02-组件规格/01-发现页框架.md': { t: '发现页框架', d: 'DiscoveryShell 组件规格。' },
    '05-调研资料/02-组件规格/02-Feed网格.md': { t: 'Feed 网格', d: 'FeedGrid 组件规格。' },
    '05-调研资料/02-组件规格/03-Moment-Plus.md': { t: 'Moment Plus', d: '玻璃拟态视频卡片规格。' },
    '05-调研资料/02-组件规格/04-推荐能力.md': { t: '推荐能力', d: '推荐模块能力矩阵。' },
    '05-调研资料/02-组件规格/05-搜索结果.md': { t: '搜索结果', d: 'SearchResults 组件规格。' },
    '05-调研资料/03-视觉参考/README.md': { t: '视觉参考', d: '视觉参考目录。' },
    '05-调研资料/03-视觉参考/小红书发现页规格.md': { t: '小红书发现页规格', d: '参考实现规格与截图。' },
    '05-调研资料/04-数据调研/README.md': { t: '数据调研', d: '数据调研入口。' },
    '05-调研资料/04-数据调研/数据集需求.md': { t: '数据集需求', d: '公开数据集需求清单与评估。' },
};
const PIPELINE = [
    {
        num: '01',
        name: '内容 / 用户 / 真实交互',
        tag: '输入层',
        sub: 'Note · User · 点赞 / 评论 / 关注',
        desc: '系统只消费真实发生的事实：笔记与用户数据，以及点赞、评论、关注等交互事件。内容在审核通过且公开之前不会进入任何推荐池。',
        docs: ['02-系统架构/03-笔记发布流程.md', '02-系统架构/05-社交流程.md'],
    },
    {
        num: '02',
        name: '统一数据契约与可见性',
        tag: '契约层',
        sub: 'canonical 交互 · APPROVED + PUBLIC',
        desc: '交互落成固定 schema，空 ID、未来泄漏会被拒绝；可见性规则在召回、重排与返回前反复执行，防止内容泄露。',
        docs: ['02-系统架构/01-系统总览.md', '04-设计规范/02-内容域/01-发布.md'],
    },
    {
        num: '03',
        name: '多路候选生成（召回）',
        tag: '召回层',
        sub: 'hot · vector · follow · new_note · tag · itemcf · explore',
        desc: '七路并行召回，min-max 归一化、运行时权重、按 noteId 去重，合并后最多 3,000 条；单路失败可降级，不伪造随机分数。',
        docs: ['04-设计规范/05-推荐域/01-召回.md', '02-系统架构/04-Feed推荐流程.md'],
    },
    {
        num: '04',
        name: '粗排 → 精排 → 业务重排',
        tag: '排序层',
        sub: '50D XGBoost → 500D DCN-V2 → MMR / 疲劳 / pin',
        desc: '50 维粗排保留 Top 500；500 维精排输出六目标分数并几何融合；MMR 多样性、同作者/类目限制与运营 pin 完成最终排序。',
        docs: ['04-设计规范/05-推荐域/02-排序.md', '04-设计规范/05-推荐域/03-重排.md'],
    },
    {
        num: '05',
        name: '稳定 Feed 快照与 API 返回',
        tag: '出口层',
        sub: 'Session · Redis 快照 · 游标分页',
        desc: '首屏结果固化到 Redis 快照，分页按游标切片、顺序稳定；返回前再次读取 DB 剔除被拒绝、删除或改私密的内容。',
        docs: ['04-设计规范/04-Feed域/01-会话.md', '04-设计规范/04-Feed域/03-缓存.md'],
    },
    {
        num: '06',
        name: '真实曝光 / 点击 / 六目标反馈',
        tag: '反馈层',
        sub: 'eventId · session · position · 归因窗口',
        desc: '卡片进入可视区域才产生曝光事实，后续行为在归因窗口内关联到该曝光；同一 eventId 幂等落库，可安全重放。',
        docs: ['04-设计规范/04-Feed域/02-曝光.md', '01-项目手册/02-实现状态.md'],
    },
    {
        num: '07',
        name: '无泄漏训练 · 评估 · 模型发布',
        tag: '学习层',
        sub: 'PIT 样本 → shadow/canary → champion',
        desc: '样本只用曝光时点之前的特征；离线分群指标通过后 shadow → canary → 人工审批 → champion，制品与数据版本全程可追溯。',
        docs: ['02-系统架构/08-训练管道.md', '04-设计规范/09-机器学习域/02-模型训练.md'],
    },
];
const QUICK_DOCS = [
    { path: '01-项目手册/01-快速开始.md', kind: '运行手册', title: '快速开始', desc: '第一次启动与常见故障。' },
    { path: '01-项目手册/02-实现状态.md', kind: '事实源', title: '实现状态', desc: '已完成 / 基线 / 未实现逐项核对。' },
    { path: '01-项目手册/03-验收矩阵.md', kind: '验收证据', title: '验收矩阵', desc: '全部命令、日期与结果快照。' },
    { path: '02-系统架构/01-系统总览.md', kind: '系统架构', title: '系统总览', desc: '当前架构与 8 个业务闭环。' },
    { path: '02-系统架构/04-Feed推荐流程.md', kind: '主链', title: '推荐流程', desc: '七路召回到游标分页的完整链路。' },
    { path: '02-系统架构/08-训练管道.md', kind: 'MLOps', title: '训练管道', desc: 'canonical 数据到模型发布。' },
    { path: '04-设计规范/README.md', kind: '目标设计', title: '设计规范', desc: '9 个业务域的目标设计，不代表已实现。' },
    { path: '01-项目手册/04-数据库迁移.md', kind: '数据库', title: '数据库迁移', desc: 'V1-V4 迁移契约与故障处理。' },
];
const FLOW_ORDER = [
    '02-系统架构/02-认证流程.md',
    '02-系统架构/03-笔记发布流程.md',
    '02-系统架构/04-Feed推荐流程.md',
    '02-系统架构/08-训练管道.md',
];
const FLOW_LABELS = {
    '02-系统架构/02-认证流程.md': '认证闭环',
    '02-系统架构/03-笔记发布流程.md': '内容闭环',
    '02-系统架构/04-Feed推荐流程.md': 'Feed 推荐',
    '02-系统架构/08-训练管道.md': '训练管道',
};
/* ============ 加载后的受信任快照 ============ */
const docs = loadDocs();
const docMap = new Map();
for (const doc of docs) {
    if (!docMap.has(doc.path))
        docMap.set(doc.path, doc);
}
const flows = loadFlows(); /* ============ 文档元数据（常量优先，缺失回退到文档字段） ============ */
function docTitle(doc) {
    if (!isDocData(doc))
        return '未命名文档';
    return (DOC_META[doc.path] && isNonEmptyString(DOC_META[doc.path].t)) ? DOC_META[doc.path].t : doc.title;
}
function docDesc(doc) {
    if (!isDocData(doc))
        return '';
    return (DOC_META[doc.path] && isNonEmptyString(DOC_META[doc.path].d)) ? DOC_META[doc.path].d : '';
}
function kindOf(doc) {
    if (!isDocData(doc) || !isNonEmptyString(doc.group))
        return { kind: '文档', color: 'var(--faint)' };
    const meta = GROUP_META[doc.group];
    return meta ? { kind: meta.kind, color: meta.color } : { kind: doc.group, color: 'var(--faint)' };
}
/* ============ 有序目录 ============ */
function orderedDocs() {
    const byGroup = new Map();
    for (const doc of docs) {
        if (!isDocData(doc) || !isNonEmptyString(doc.group))
            continue;
        const list = byGroup.get(doc.group);
        if (list)
            list.push(doc);
        else
            byGroup.set(doc.group, [doc]);
    }
    const known = new Set(GROUP_ORDER);
    const rest = [...byGroup.keys()].filter((g) => !known.has(g)).sort();
    const out = [];
    for (const group of [...GROUP_ORDER, ...rest]) {
        const list = byGroup.get(group) ?? [];
        const sorted = [...list].sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true }));
        for (const doc of sorted)
            out.push(doc);
    }
    return out;
}
const ORDERED = orderedDocs();
/* ============ 符号计数（有上限，防恶意输入） ============ */
const MAX_SYMBOL_COUNT = 10000;
function countSymbol(text, symbol) {
    if (typeof text !== 'string' || !isNonEmptyString(symbol))
        return 0;
    let n = 0;
    let i = text.indexOf(symbol);
    while (i >= 0) {
        n += 1;
        if (n >= MAX_SYMBOL_COUNT)
            break;
        i = text.indexOf(symbol, i + 1);
    }
    return n;
}
const MAX_STATUS_SECTIONS = 512;
function parseStatusSections(content) {
    if (typeof content !== 'string' || content.length === 0)
        return [];
    const heads = [];
    const re = /^##\s+(.+)$/gm;
    let m;
    while ((m = re.exec(content)) !== null) {
        if (m.index < 0 || !isNonEmptyString(m[1]))
            continue;
        heads.push({ idx: m.index + m[0].length, name: m[1].trim() });
        if (heads.length >= MAX_STATUS_SECTIONS)
            break;
    }
    const out = [];
    for (let i = 0; i < heads.length; i += 1) {
        const head = heads[i];
        const end = i + 1 < heads.length ? heads[i + 1].idx - 4 : content.length;
        const body = end > head.idx ? content.slice(head.idx, end) : '';
        const name = head.name.replace(/\s*[（(].*?[)）]\s*$/, '');
        if (!/^\d+\./.test(name))
            continue;
        const clean = name.replace(/^\d+\.\s*/, '');
        if (!isNonEmptyString(clean))
            continue;
        out.push({
            name: clean,
            ok: countSymbol(body, '✅'),
            partial: countSymbol(body, '🔶'),
            none: countSymbol(body, '⬜'),
        });
    }
    return out;
}
function collectFacts() {
    const defaults = {
        ts: '157',
        web: '198 passed, 12 skipped',
        ml: '73 passed, 6 skipped',
        specs: '31',
    };
    const acc = docMap.get('01-项目手册/03-验收矩阵.md');
    const a = acc && typeof acc.content === 'string' ? acc.content : '';
    const pairs = [];
    try {
        const re1 = /`?(\d+)\s+passed,\s*(\d+)\s+skipped`?/g;
        let m;
        while ((m = re1.exec(a)) !== null) {
            if (isNonEmptyString(m[1]) && isNonEmptyString(m[2]) && pairs.length < 16) {
                pairs.push([m[1], m[2]]);
            }
        }
        const tsMatch = a.match(/Vitest\s+31\s+个\s+spec\s*\/\s*`?(\d+)\s+passed/);
        return {
            ts: tsMatch && /^\d+$/.test(tsMatch[1]) ? tsMatch[1] : defaults.ts,
            web: pairs.length > 0 ? pairs[0][0] + ' passed, ' + pairs[0][1] + ' skipped' : defaults.web,
            ml: pairs.length > 1 ? pairs[1][0] + ' passed, ' + pairs[1][1] + ' skipped' : defaults.ml,
            specs: defaults.specs,
        };
    }
    catch {
        return defaults;
    }
}
const facts = collectFacts();
/* ============ 数字文本（只允许 \d+，否则按需回退） ============ */
function digitsOf(value) {
    if (typeof value !== 'string')
        return '0';
    const m = value.match(/\d+/);
    return m ? m[0] : value;
}
/* ============ 统计板 ============ */
function renderStats() {
    const band = q('stat-band');
    let domainCount = 0;
    const seen = new Set();
    for (const doc of docs) {
        if (!isDocData(doc))
            continue;
        if (doc.group !== '04-设计规范' || !/^04-设计规范\/\d{2}-[^/]+\//.test(doc.path))
            continue;
        const dir = doc.path.split('/')[1];
        if (isNonEmptyString(dir) && !seen.has(dir)) {
            seen.add(dir);
            domainCount += 1;
        }
    }
    const cells = [
        { value: String(docs.length), label: '篇文档' },
        { value: domainCount > 0 ? String(domainCount) : '9', label: '个业务域' },
        { value: '7', label: '路召回' },
        { value: digitsOf(facts.ts), label: 'TS 用例通过' },
        { value: digitsOf(facts.web), label: 'Web E2E 通过' },
        { value: digitsOf(facts.ml), label: 'ML 用例通过' },
    ];
    const cellsDom = [];
    for (const c of cells) {
        const cell = el('div', 'stat-cell');
        const b = document.createElement('b');
        b.textContent = c.value;
        cell.append(b, el('span', '', c.label));
        cellsDom.push(cell);
    }
    band.replaceChildren(...cellsDom);
}
/* ============ 管线 ============ */
let activeStage = 0;
function renderPipeline() {
    const rail = q('pipeline-rail');
    const detail = q('pipeline-detail');
    const buttons = [];
    for (let i = 0; i < PIPELINE.length; i += 1) {
        const stage = PIPELINE[i];
        if (!isRecord(stage) || !isNonEmptyString(stage.num) || !isNonEmptyString(stage.name))
            continue;
        const btn = el('button', 'stage-btn' + (i === activeStage ? ' active' : ''));
        btn.type = 'button';
        btn.append(el('span', 'st-num', 'STAGE ' + stage.num));
        btn.append(el('span', 'st-tag', isNonEmptyString(stage.tag) ? stage.tag : ''));
        btn.append(el('b', '', stage.name));
        btn.append(el('span', '', isNonEmptyString(stage.sub) ? stage.sub : ''));
        const index = i;
        btn.addEventListener('click', () => {
            activeStage = index;
            for (let bi = 0; bi < buttons.length; bi += 1) {
                buttons[bi].classList.toggle('active', bi === index);
            }
            renderPipelineDetail(detail);
        });
        buttons.push(btn);
        rail.append(btn);
        if (i < PIPELINE.length - 1) {
            rail.append(el('span', 'stage-arrow', '→'));
        }
    }
    renderPipelineDetail(detail);
}
function renderPipelineDetail(detail) {
    const stage = PIPELINE[activeStage];
    if (!isRecord(stage) || !isNonEmptyString(stage.num) || !isNonEmptyString(stage.name)) {
        detail.replaceChildren();
        return;
    }
    const left = el('div', 'pd-left');
    left.append(el('h3', '', stage.num + ' · ' + stage.name));
    left.append(el('p', '', isNonEmptyString(stage.desc) ? stage.desc : ''));
    left.append(el('div', 'pd-path', isNonEmptyString(stage.sub) ? stage.sub : ''));
    const docsBox = el('div', 'pd-docs');
    docsBox.append(el('span', 'st-num', 'RELATED DOCS'));
    if (Array.isArray(stage.docs)) {
        for (const path of stage.docs) {
            if (!isNonEmptyString(path))
                continue;
            const doc = docMap.get(path);
            if (!doc)
                continue;
            const link = el('a', 'pd-doc');
            link.href = '#文档=' + encodeURIComponent(path);
            link.dataset.doc = path;
            link.append(el('span', '', docTitle(doc)));
            link.append(el('span', 'pd-doc-arrow', '→'));
            docsBox.append(link);
        }
    }
    detail.replaceChildren(left, docsBox);
} /* ============ 状态板（数字全为 \d+，禁止 innerHTML 注入面） ============ */
function statusCountsHtml(ok, partial, none, withSymbols) {
    const box = el('div', 'status-counts');
    const okSpan = el('span', 'ok', digitsOf(String(ok)) + (withSymbols ? ' ✅' : ''));
    box.append(okSpan);
    box.append(el('span', '', ' · '));
    box.append(el('span', 'partial', digitsOf(String(partial)) + (withSymbols ? ' 🔶' : '')));
    box.append(el('span', '', ' · '));
    box.append(el('span', 'none', digitsOf(String(none)) + (withSymbols ? ' ⬜' : '')));
    return box;
}
function renderStatus() {
    const impl = docMap.get('01-项目手册/02-实现状态.md');
    const panel = q('status-panel');
    if (!impl || typeof impl.content !== 'string') {
        panel.replaceChildren(el('p', '', '实现状态文档缺失，无法展示按域状态。'));
        return;
    }
    const sections = parseStatusSections(impl.content);
    let totalOk = 0;
    let totalPartial = 0;
    let totalNone = 0;
    for (const s of sections) {
        totalOk += s.ok;
        totalPartial += s.partial;
        totalNone += s.none;
    }
    const legend = el('div', 'status-row');
    legend.append(el('div', 'sr-name', '合计'));
    const legendBar = el('div', 'status-bar');
    const total = totalOk + totalPartial + totalNone;
    if (total > 0) {
        for (const [cls, value] of [['sb-ok', totalOk], ['sb-partial', totalPartial], ['sb-none', totalNone]]) {
            if (value <= 0)
                continue;
            const seg = document.createElement('i');
            seg.className = cls;
            seg.style.width = Math.round((value / total) * 100) + '%';
            legendBar.append(seg);
        }
    }
    legend.append(legendBar, statusCountsHtml(totalOk, totalPartial, totalNone, true));
    const rows = [legend];
    for (const s of sections) {
        const row = el('div', 'status-row');
        const bar = el('div', 'status-bar');
        const rowTotal = s.ok + s.partial + s.none;
        if (rowTotal > 0) {
            for (const [cls, value] of [['sb-ok', s.ok], ['sb-partial', s.partial], ['sb-none', s.none]]) {
                if (value <= 0)
                    continue;
                const seg = document.createElement('i');
                seg.className = cls;
                seg.style.width = Math.round((value / rowTotal) * 100) + '%';
                bar.append(seg);
            }
        }
        row.append(el('div', 'sr-name', s.name), bar, statusCountsHtml(s.ok, s.partial, s.none, false));
        rows.push(row);
    }
    panel.replaceChildren(...rows);
}
/* ============ 事实列表 ============ */
function renderFacts() {
    const list = q('facts-list');
    const rows = [
        { label: 'TS 后端', value: 'tsc 0 errors · ' + facts.specs + ' spec / ' + facts.ts + ' passed', cls: 'val' },
        { label: 'Web 浏览器', value: facts.web + '（210 项 / 3 projects）', cls: 'val' },
        { label: 'ML 单元', value: facts.ml + ' + 8 subtests', cls: 'val' },
        { label: '数据库', value: 'V1-V4 迁移契约通过', cls: 'val' },
        { label: 'MLOps', value: 'MLflow / DVC round-trip 通过', cls: 'val' },
        { label: '生产发布', value: '无 champion · 曝光闭环未完成', cls: 'warn' },
        { label: '远端 CI', value: 'GitHub Actions 未实跑', cls: 'warn' },
    ];
    const flat = [];
    for (const r of rows) {
        const dt = document.createElement('dt');
        dt.textContent = r.label;
        const dd = document.createElement('dd');
        dd.append(el('span', r.cls, r.value));
        flat.push(dt, dd);
    }
    list.replaceChildren(...flat);
}
/* ============ 领域板 ============ */
function domainOf(path) {
    if (typeof path !== 'string')
        return '';
    const m = path.match(/^04-设计规范\/(\d{2}-[^/]+)\//);
    return m && isNonEmptyString(m[1]) ? m[1] : '';
}
function renderDomains() {
    const grid = q('domain-grid');
    const counts = new Map();
    for (const doc of docs) {
        if (!isDocData(doc))
            continue;
        const d = domainOf(doc.path);
        if (isNonEmptyString(d))
            counts.set(d, (counts.get(d) ?? 0) + 1);
    }
    const cards = [];
    for (const meta of DOMAIN_META) {
        const card = el('a', 'domain-card');
        card.style.setProperty('--dc', meta.color);
        card.href = '#文档=' + encodeURIComponent('04-设计规范/README.md');
        card.dataset.doc = '04-设计规范/README.md';
        const top = el('div', 'dc-top');
        const name = el('h3', '', meta.name);
        const en = el('span', 'dc-en', meta.en);
        top.append(name, en);
        card.append(top);
        card.append(el('p', '', meta.desc));
        card.append(el('span', 'dc-more', '查看设计 →'));
        top.append(el('span', 'dc-count', (counts.get(meta.dir) ?? 0) + ' 篇设计文档'));
        cards.push(card);
    }
    grid.replaceChildren(...cards);
    const strip = q('group-strip');
    const groupCards = [];
    for (const g of GROUP_ORDER) {
        if (g === '00-总览')
            continue;
        const meta = GROUP_META[g];
        if (!meta)
            continue;
        let count = 0;
        for (const doc of docs) {
            if (isDocData(doc) && doc.group === g)
                count += 1;
        }
        const card = el('a', 'group-card');
        card.href = '#plate-library';
        card.append(el('b', '', meta.name + ' · ' + count + ' 篇'));
        card.append(el('span', '', meta.blurb));
        let first;
        for (const d of ORDERED) {
            if (d.group === g) {
                first = d;
                break;
            }
        }
        if (first)
            card.append(el('code', '', '→ ' + first.path.split('/').slice(0, 2).join('/')));
        groupCards.push(card);
    }
    strip.replaceChildren(...groupCards);
}
/* ============ 速览 ============ */
function renderQuick() {
    const grid = q('quick-grid');
    const cards = [];
    for (const item of QUICK_DOCS) {
        const doc = docMap.get(item.path);
        if (!doc)
            continue;
        const card = el('a', 'quick-card');
        card.href = '#文档=' + encodeURIComponent(item.path);
        card.dataset.doc = item.path;
        card.append(el('span', 'qc-kind', item.kind));
        card.append(el('h3', '', docTitle(doc)));
        const fallback = isNonEmptyString(item.desc) ? item.desc : '';
        card.append(el('p', '', docDesc(doc) || fallback));
        card.append(el('code', '', item.path));
        cards.push(card);
    }
    grid.replaceChildren(...cards);
}
/* ============ 资料库 ============ */
function renderLibrary() {
    const list = q('library-list');
    const count = q('library-count');
    count.textContent = String(docs.length) + ' 篇文档';
    const groups = new Map();
    for (const doc of ORDERED) {
        if (!isDocData(doc) || !isNonEmptyString(doc.group))
            continue;
        const bucket = groups.get(doc.group);
        if (bucket)
            bucket.push(doc);
        else
            groups.set(doc.group, [doc]);
    }
    const blocks = [];
    for (const group of groups.keys()) {
        const list2 = groups.get(group);
        if (!list2 || list2.length === 0)
            continue;
        const meta = GROUP_META[group];
        const block = el('div', 'group-block');
        const head = el('div', 'group-block-head');
        head.append(el('b', '', meta ? meta.name : group));
        head.append(el('span', '', meta ? meta.blurb : ''));
        head.append(el('code', '', group + ' /'));
        block.append(head);
        for (const doc of list2) {
            const kind = kindOf(doc);
            const row = el('a', 'doc-row');
            row.href = '#文档=' + encodeURIComponent(doc.path);
            row.dataset.doc = doc.path;
            const chip = el('span', 'dr-kind', kind.kind);
            chip.style.setProperty('--dk', kind.color);
            const title = el('div', 'dr-title', docTitle(doc));
            let descText = docDesc(doc);
            if (!descText) {
                const line = doc.content.split('\n').find((l) => l.trim() && !l.startsWith('#'));
                descText = (line ?? '').trim().slice(0, 90);
            }
            const desc = el('div', 'dr-desc', descText);
            const txt = el('div', '');
            txt.append(title, desc);
            row.append(chip, txt, el('code', 'dr-path', doc.path));
            block.append(row);
        }
        blocks.push(block);
    }
    list.replaceChildren(...blocks);
}
function filterLibrary(query) {
    const normalized = typeof query === 'string' ? query.trim().toLocaleLowerCase('zh-CN') : '';
    const rows = Array.from(document.querySelectorAll('#library-list .doc-row'));
    const cards = Array.from(document.querySelectorAll('#quick-grid .quick-card'));
    let visible = 0;
    for (const row of rows) {
        const text = (row.textContent ?? '').toLocaleLowerCase('zh-CN');
        const matches = !normalized || text.includes(normalized);
        row.hidden = !matches;
        if (matches)
            visible += 1;
    }
    for (const card of cards) {
        const text = (card.textContent ?? '').toLocaleLowerCase('zh-CN');
        card.hidden = !!normalized && !text.includes(normalized);
    }
    const tip = document.getElementById('empty-tip');
    if (tip)
        tip.style.display = visible ? 'none' : 'block';
} /* ============ 流程图 SVG（DOM 构建，保持既有类名/几何，全部数值 clamp） ============ */
const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_GRID = 64;
const FLOW_NODE_TYPES = new Set(['backend', 'database', 'frontend', 'messagebus', 'security']);
const FLOW_EDGE_VARIANTS = new Set(['default', 'dashed', 'emphasis', 'return']);
function flowSizes(flow) {
    const isData = flow.diagram_type === 'dataflow';
    const laneList = Array.isArray(flow.lanes) ? flow.lanes : [];
    const laneIdx = new Map();
    for (const lane of laneList) {
        if (isRecord(lane) && isNonEmptyString(lane.id) && !laneIdx.has(lane.id)) {
            laneIdx.set(lane.id, laneIdx.size);
        }
    }
    const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
    let nCols = isData ? (Array.isArray(flow.stages) ? flow.stages.length : 0) : 1;
    let nRows = isData ? 1 : Math.max(1, laneIdx.size);
    for (const node of nodes) {
        if (!isRecord(node))
            continue;
        if (isData) {
            const row = clampInt(toFiniteNumber(node.row, 0), 0, MAX_GRID);
            nRows = Math.max(nRows, row + 1);
        }
        else {
            const col = clampInt(toFiniteNumber(node.col, 0), 0, MAX_GRID);
            nCols = Math.max(nCols, col + 1);
        }
    }
    nCols = clampInt(nCols, 1, MAX_GRID);
    nRows = clampInt(nRows, 1, MAX_GRID);
    return {
        isData,
        nCols,
        nRows,
        laneIdx,
        cellW: isData ? 218 : 226,
        cellH: isData ? 122 : 156,
        boxW: isData ? 172 : 204,
        boxH: isData ? 54 : 62,
        padL: isData ? 26 : 132,
        padT: isData ? 70 : 66,
    };
}
function markerFor(variant) {
    if (!isNonEmptyString(variant) || !FLOW_EDGE_VARIANTS.has(variant))
        return 'url(#m-ink)';
    if (variant === 'emphasis')
        return 'url(#m-accent)';
    if (variant === 'dashed' || variant === 'return')
        return 'url(#m-muted)';
    return 'url(#m-ink)';
}
function renderFlowSvg(flow) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 0 0');
    svg.setAttribute('role', 'img');
    svg.classList.add('flow-svg');
    if (!flow)
        return svg;
    const S = flowSizes(flow);
    const isData = S.isData;
    const width = clampInt(S.padL + S.nCols * S.cellW + 36, 60, 16000);
    const height = clampInt(S.padT + S.nRows * S.cellH + (isData ? 34 : 108), 60, 16000);
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    const defs = document.createElementNS(SVG_NS, 'defs');
    for (const [id, color] of [
        ['m-accent', '#dd4a24'],
        ['m-ink', 'var(--ink)'],
        ['m-muted', 'var(--faint)'],
    ]) {
        const marker = document.createElementNS(SVG_NS, 'marker');
        marker.setAttribute('id', id);
        marker.setAttribute('viewBox', '0 0 10 10');
        marker.setAttribute('refX', '8');
        marker.setAttribute('refY', '5');
        marker.setAttribute('markerWidth', '6.5');
        marker.setAttribute('markerHeight', '6.5');
        marker.setAttribute('orient', 'auto-start-reverse');
        const p = document.createElementNS(SVG_NS, 'path');
        p.setAttribute('d', 'M 0 1 L 9 5 L 0 9 z');
        p.setAttribute('fill', color);
        marker.append(p);
        defs.append(marker);
    }
    svg.append(defs);
    const pos = new Map();
    const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
    for (const node of nodes) {
        if (!isRecord(node) || !isNonEmptyString(node.id))
            continue;
        const xi = isData
            ? clampInt(toFiniteNumber(node.stage, 0), 0, S.nCols - 1)
            : clampInt(toFiniteNumber(node.col, 0), 0, S.nCols - 1);
        const yi = isData
            ? clampInt(toFiniteNumber(node.row, 0), 0, S.nRows - 1)
            : (() => {
                const laneIndex = isNonEmptyString(node.lane) ? S.laneIdx.get(node.lane) : undefined;
                return laneIndex !== undefined
                    ? clampInt(laneIndex, 0, S.nRows - 1)
                    : clampInt(toFiniteNumber(node.row, 0), 0, S.nRows - 1);
            })();
        pos.set(node.id, { x: S.padL + xi * S.cellW + S.cellW / 2, y: S.padT + yi * S.cellH + S.cellH / 2 });
    }
    const grid = document.createElementNS(SVG_NS, 'g');
    grid.classList.add('flow-grid');
    for (let c = 0; c <= S.nCols; c += 1) {
        const line = document.createElementNS(SVG_NS, 'line');
        const x = S.padL + c * S.cellW;
        line.setAttribute('x1', String(x));
        line.setAttribute('y1', String(S.padT));
        line.setAttribute('x2', String(x));
        line.setAttribute('y2', String(S.padT + S.nRows * S.cellH));
        grid.append(line);
    }
    if (!isData) {
        for (let r = 0; r <= S.nRows; r += 1) {
            const line = document.createElementNS(SVG_NS, 'line');
            const y = S.padT + r * S.cellH;
            line.setAttribute('x1', String(S.padL));
            line.setAttribute('y1', String(y));
            line.setAttribute('x2', String(S.padL + S.nCols * S.cellW));
            line.setAttribute('y2', String(y));
            grid.append(line);
        }
    }
    svg.append(grid);
    const groups = Array.isArray(flow.groups) ? flow.groups : [];
    for (const grp of groups) {
        if (!isRecord(grp) || !isNonEmptyString(grp.label))
            continue;
        const laneIndex = isNonEmptyString(grp.lane) ? S.laneIdx.get(grp.lane) : undefined;
        const fromCol = clampInt(toFiniteNumber(grp.fromCol, 0), 0, S.nCols - 1);
        const toCol = clampInt(toFiniteNumber(grp.toCol, fromCol), fromCol, S.nCols - 1);
        if (laneIndex === undefined)
            continue;
        const row = clampInt(laneIndex, 0, S.nRows - 1);
        const g = document.createElementNS(SVG_NS, 'g');
        g.classList.add('fgroup');
        const x = S.padL + fromCol * S.cellW - 5;
        const y = S.padT + row * S.cellH + 10;
        const w = (toCol - fromCol + 1) * S.cellW + 10;
        const h = S.cellH - 20;
        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', String(x));
        rect.setAttribute('y', String(y));
        rect.setAttribute('width', String(Math.max(0, w)));
        rect.setAttribute('height', String(Math.max(0, h)));
        rect.setAttribute('rx', '12');
        g.append(rect);
        const text = document.createElementNS(SVG_NS, 'text');
        text.setAttribute('x', String(x + 12));
        text.setAttribute('y', String(y + 20));
        text.textContent = safeText(grp.label, 60);
        g.append(text);
        svg.append(g);
    }
    const headerText = (cls, x, y, text, anchor) => {
        const t = document.createElementNS(SVG_NS, 'text');
        t.classList.add(cls);
        t.setAttribute('x', String(x));
        t.setAttribute('y', String(y));
        t.setAttribute('text-anchor', anchor);
        t.textContent = text;
        svg.append(t);
    };
    if (isData) {
        const stages = Array.isArray(flow.stages) ? flow.stages : [];
        for (let i = 0; i < Math.min(S.nCols, stages.length); i += 1) {
            const stage = stages[i];
            if (!isRecord(stage) || !isNonEmptyString(stage.label))
                continue;
            headerText('flow-header', S.padL + i * S.cellW + S.cellW / 2, S.padT - 22, safeText(stage.label, 40), 'middle');
        }
    }
    else {
        const phases = Array.isArray(flow.phases) ? flow.phases : [];
        for (const phase of phases) {
            if (!isRecord(phase) || !isNonEmptyString(phase.label))
                continue;
            const fromCol = clampInt(toFiniteNumber(phase.fromCol, 0), 0, S.nCols - 1);
            const toCol = clampInt(toFiniteNumber(phase.toCol, fromCol), fromCol, S.nCols - 1);
            const mid = S.padL + ((fromCol + toCol) / 2 + 0.5) * S.cellW;
            headerText('flow-header', mid, S.padT - 22, safeText(phase.label, 40), 'middle');
        }
        for (const lane of Array.isArray(flow.lanes) ? flow.lanes : []) {
            if (!isRecord(lane) || !isNonEmptyString(lane.id))
                continue;
            const laneIndex = S.laneIdx.get(lane.id);
            if (laneIndex === undefined)
                continue;
            const r = clampInt(laneIndex, 0, S.nRows - 1);
            headerText('flow-lane', S.padL - 14, S.padT + r * S.cellH + S.cellH / 2 + 4, safeText(lane.label, 30), 'end');
        }
    }
    const edges = (() => {
        const flowsArr = Array.isArray(flow.flows) ? flow.flows : null;
        const edgesArr = Array.isArray(flow.edges) ? flow.edges : null;
        if (flowsArr && flowsArr.length > 0)
            return flowsArr;
        return edgesArr ?? [];
    })();
    for (const edge of edges) {
        if (!isRecord(edge) || !isNonEmptyString(edge.from) || !isNonEmptyString(edge.to))
            continue;
        const a = pos.get(edge.from);
        const b = pos.get(edge.to);
        if (!a || !b)
            continue;
        const variant = isNonEmptyString(edge.variant) ? edge.variant : 'default';
        const isReturn = variant === 'return' || edge.fromSide === 'bottom' || edge.toSide === 'bottom';
        const g = document.createElementNS(SVG_NS, 'g');
        g.classList.add('fedge', 'fedge-' + (FLOW_EDGE_VARIANTS.has(variant) ? variant : 'default'));
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('marker-end', markerFor(variant));
        let d = '';
        let labelX = 0;
        let labelY = 0;
        if (isReturn) {
            const depth = Math.max(a.y, b.y) + 74;
            d = 'M ' + a.x + ' ' + (a.y + S.boxH / 2) + ' C ' + a.x + ' ' + depth + ', ' + b.x + ' ' + depth + ', ' + b.x + ' ' + (b.y + S.boxH / 2);
            labelX = (a.x + b.x) / 2;
            labelY = depth + 16;
        }
        else {
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            let sx = a.x;
            let sy = a.y;
            let tx = b.x;
            let ty = b.y;
            if (Math.abs(dx) > 2) {
                sx += Math.sign(dx) * (S.boxW / 2);
                tx -= Math.sign(dx) * (S.boxW / 2);
            }
            else if (Math.abs(dy) > 2) {
                sy += Math.sign(dy) * (S.boxH / 2);
                ty -= Math.sign(dy) * (S.boxH / 2);
            }
            else {
                sy += S.boxH / 2;
                ty -= S.boxH / 2;
            }
            const mx = (sx + tx) / 2;
            d = 'M ' + sx + ' ' + sy + ' L ' + mx + ' ' + sy + ' L ' + mx + ' ' + ty + ' L ' + tx + ' ' + ty;
            const vertical = Math.abs(sx - tx) < 2;
            labelX = vertical ? mx + 14 : mx;
            labelY = vertical ? (sy + ty) / 2 + 4 : (sy + ty) / 2 - 8;
        }
        path.setAttribute('d', d);
        g.append(path);
        if (isNonEmptyString(edge.label)) {
            const text = document.createElementNS(SVG_NS, 'text');
            text.classList.add('fedge-text');
            text.setAttribute('x', String(labelX));
            text.setAttribute('y', String(labelY));
            text.textContent = safeText(edge.label, 36);
            g.append(text);
        }
        svg.append(g);
    }
    for (const node of nodes) {
        if (!isRecord(node) || !isNonEmptyString(node.id))
            continue;
        const p = pos.get(node.id);
        if (!p)
            continue;
        const type = isNonEmptyString(node.type) && FLOW_NODE_TYPES.has(node.type) ? node.type : 'backend';
        const label = safeText(node.label, 60);
        const sublabel = safeText(node.sublabel, 80);
        const g = document.createElementNS(SVG_NS, 'g');
        g.classList.add('fnode', 'fn-' + type);
        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', String(p.x - S.boxW / 2));
        rect.setAttribute('y', String(p.y - S.boxH / 2));
        rect.setAttribute('width', String(S.boxW));
        rect.setAttribute('height', String(S.boxH));
        rect.setAttribute('rx', '7');
        g.append(rect);
        const bar = document.createElementNS(SVG_NS, 'rect');
        bar.classList.add('fbar');
        bar.setAttribute('x', String(p.x - S.boxW / 2));
        bar.setAttribute('y', String(p.y - S.boxH / 2));
        bar.setAttribute('width', '4');
        bar.setAttribute('height', String(S.boxH));
        bar.setAttribute('rx', '2');
        g.append(bar);
        const labelNode = document.createElementNS(SVG_NS, 'text');
        labelNode.classList.add('fnode-label');
        labelNode.setAttribute('x', String(p.x));
        labelNode.setAttribute('y', String(sublabel ? p.y - 5 : p.y + 5));
        labelNode.textContent = label;
        g.append(labelNode);
        if (sublabel) {
            const sub = document.createElementNS(SVG_NS, 'text');
            sub.classList.add('fnode-sub');
            sub.setAttribute('x', String(p.x));
            sub.setAttribute('y', String(p.y + 15));
            sub.textContent = sublabel;
            g.append(sub);
        }
        const title = document.createElementNS(SVG_NS, 'title');
        title.textContent = label + (sublabel ? ' — ' + sublabel : '');
        g.append(title);
        svg.append(g);
    }
    return svg;
}
/* ============ 流程图说明（字段逐项校验，缺失链接则不渲染链接） ============ */
function renderFlowNotice(host, flow, flowPath) {
    if (host === null)
        return;
    host.replaceChildren();
    const notice = flow && isRecord(flow.meta) && isRecord(flow.meta.notice) ? flow.meta.notice : null;
    if (!notice)
        return;
    const label = isNonEmptyString(notice.label) ? notice.label : '';
    const text = isNonEmptyString(notice.text) ? notice.text : '';
    const hrefRaw = isRecord(notice.link) && isNonEmptyString(notice.link.href) ? notice.link.href : '';
    const linkLabel = isRecord(notice.link) && isNonEmptyString(notice.link.label) ? notice.link.label : '';
    if (label || text) {
        const b = document.createElement('b');
        b.textContent = label + '：';
        host.append(b);
        const span = document.createElement('span');
        span.textContent = text;
        host.append(span);
    }
    if (isNonEmptyString(hrefRaw) && isNonEmptyString(linkLabel)) {
        // href 是相对流程图所在目录的文件名；docMap 键是 docs 根相对路径，
        // 因此按流程图路径的目录部分解析，而不是粗暴去掉 ../ 前缀。
        const dir = isNonEmptyString(flowPath) ? flowPath.split('/').slice(0, -1).join('/') : '';
        const href = (dir ? dir + '/' : '') + hrefRaw.replace(/^\.\//, '');
        if (docMap.has(href)) {
            const link = document.createElement('a');
            link.href = '#文档=' + encodeURIComponent(href);
            link.dataset.doc = href;
            link.textContent = ' → ' + linkLabel;
            host.append(link);
        }
    }
}
/* ============ 首页流程图标签页（activeFlow 越界自动收拢） ============ */
const homeView = q('home-view');
const readerView = q('reader-view');
const readerContent = q('reader-content');
const readerPath = q('reader-path');
const readerMeta = q('reader-meta');
const readerTree = q('reader-tree');
const readerSearch = q('reader-search');
const readerOutline = q('reader-outline');
const readerNav = q('reader-nav');
const readerDiagram = q('reader-diagram');
const readerDiagramNotice = q('reader-diagram-notice');
const readerDiagramCanvas = q('reader-diagram-canvas');
let activeFlow = 0;
function renderFlows() {
    const tabs = q('flow-tabs');
    const canvas = q('flow-canvas');
    const notice = q('flow-notice');
    const available = [];
    for (const path of FLOW_ORDER) {
        if (isNonEmptyString(path) && flows[path])
            available.push(path);
    }
    if (available.length === 0) {
        canvas.replaceChildren();
        return;
    }
    activeFlow = clampInt(activeFlow, 0, available.length - 1);
    const buttons = [];
    for (let i = 0; i < available.length; i += 1) {
        const path = available[i];
        const meta = flows[path];
        const label = (FLOW_LABELS[path] && isNonEmptyString(FLOW_LABELS[path]) ? FLOW_LABELS[path] : '') ||
            (meta && isNonEmptyString(meta.meta.title) ? meta.meta.title : '') ||
            path.split('/').pop() ||
            '';
        const btn = el('button', 'flow-tab' + (i === activeFlow ? ' active' : ''));
        btn.type = 'button';
        btn.textContent = label;
        const index = i;
        btn.addEventListener('click', () => {
            activeFlow = index;
            for (let bi = 0; bi < buttons.length; bi += 1) {
                buttons[bi].classList.toggle('active', bi === index);
            }
            const flow = flows[available[activeFlow]];
            canvas.replaceChildren(renderFlowSvg(flow));
            renderFlowNotice(notice, flow, available[activeFlow]);
        });
        buttons.push(btn);
        tabs.append(btn);
    }
    const flow0 = flows[available[activeFlow]];
    canvas.replaceChildren(renderFlowSvg(flow0));
    renderFlowNotice(notice, flow0, available[activeFlow]);
} /* ============ 阅读器目录树 ============ */
function renderTree(query) {
    const normalized = typeof query === 'string' ? query.trim().toLocaleLowerCase('zh-CN') : '';
    const groups = new Map();
    for (const doc of ORDERED) {
        if (!isDocData(doc) || !isNonEmptyString(doc.group))
            continue;
        const bucket = groups.get(doc.group);
        if (bucket)
            bucket.push(doc);
        else
            groups.set(doc.group, [doc]);
    }
    const fragments = [];
    for (const group of groups.keys()) {
        const all = groups.get(group) ?? [];
        const list = [];
        for (const doc of all) {
            if (!normalized) {
                list.push(doc);
                continue;
            }
            const searchable = (docTitle(doc) + ' ' + doc.path + ' ' + doc.content).toLocaleLowerCase('zh-CN');
            if (searchable.includes(normalized))
                list.push(doc);
        }
        if (list.length === 0)
            continue;
        const section = el('section', 'reader-group');
        section.append(el('h2', 'reader-group-title', group));
        for (const doc of list) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'reader-doc-link';
            btn.dataset.path = doc.path;
            const dot = document.createElement('span');
            dot.className = 'rgl-dot';
            dot.style.setProperty('--rgl', kindOf(doc).color);
            const label = document.createElement('span');
            label.textContent = docTitle(doc);
            btn.append(dot, label);
            btn.addEventListener('click', () => {
                location.hash = '#文档=' + encodeURIComponent(doc.path);
            });
            section.append(btn);
        }
        fragments.push(section);
    }
    readerTree.replaceChildren(...fragments);
}
/* ============ 阅读器元信息（计数全部走 digitsOf，无 innerHTML） ============ */
function readerMetaChips(doc) {
    const chips = [];
    const kind = kindOf(doc);
    const chip = el('span', 'rm-chip');
    chip.textContent = kind.kind;
    chip.style.color = kind.color;
    chips.push(chip);
    const group = el('span', 'rm-chip');
    group.textContent = doc.group;
    chips.push(group);
    const len = el('span', 'rm-chip');
    len.textContent = doc.content.length + ' 字';
    chips.push(len);
    const ok = countSymbol(doc.content, '✅');
    const partial = countSymbol(doc.content, '🔶');
    const none = countSymbol(doc.content, '⬜');
    if (ok + partial + none > 0) {
        const status = el('span', 'rm-chip');
        const b = document.createElement('b');
        b.textContent = '状态';
        status.append(b);
        status.append(el('span', 'rm-ok', digitsOf(String(ok)) + ' ✅'));
        status.append(el('span', 'rm-partial', digitsOf(String(partial)) + ' 🔶'));
        status.append(el('span', 'rm-none', digitsOf(String(none)) + ' ⬜'));
        chips.push(status);
    }
    readerMeta.replaceChildren(...chips);
}
/* ============ 阅读器大纲 ============ */
let outlineObserver = null;
function buildOutline() {
    readerOutline.replaceChildren();
    if (outlineObserver !== null) {
        outlineObserver.disconnect();
        outlineObserver = null;
    }
    const headings = Array.from(readerContent.querySelectorAll('h2, h3')).filter((h) => isNonEmptyString(h.id));
    if (headings.length === 0)
        return;
    readerOutline.append(el('strong', 'ol-title', '本页目录'));
    const links = [];
    for (const heading of headings) {
        const link = el('a', heading.tagName === 'H3' ? 'level-3' : '');
        link.href = '#' + heading.id;
        link.textContent = heading.textContent ?? '';
        link.addEventListener('click', (event) => {
            event.preventDefault();
            heading.scrollIntoView({ behavior: 'smooth' });
        });
        readerOutline.append(link);
        links.push(link);
    }
    const meta = el('div', 'ol-meta');
    meta.append(el('div', '', '内容与数字来自 Markdown 事实源'));
    meta.append(el('div', '', '决策可能随开发迭代变化'));
    readerOutline.append(meta);
    const byId = new Map();
    for (const link of links) {
        const href = link.getAttribute('href');
        if (isNonEmptyString(href))
            byId.set(href.slice(1), link);
    }
    if (typeof IntersectionObserver !== 'undefined') {
        outlineObserver = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting)
                    continue;
                const target = entry.target;
                for (const link of links)
                    link.classList.remove('active');
                const active = byId.get(target.id);
                if (active)
                    active.classList.add('active');
            }
        }, { rootMargin: '-10% 0px -75% 0px' });
        for (const heading of headings)
            outlineObserver.observe(heading);
    }
}
/* ============ 上一篇 / 下一篇 ============ */
function buildNav(path) {
    let index = -1;
    for (let i = 0; i < ORDERED.length; i += 1) {
        if (ORDERED[i].path === path) {
            index = i;
            break;
        }
    }
    const prev = index > 0 ? ORDERED[index - 1] : null;
    const next = index >= 0 && index < ORDERED.length - 1 ? ORDERED[index + 1] : null;
    readerNav.replaceChildren();
    if (prev) {
        const link = el('a', 'prev');
        link.href = '#文档=' + encodeURIComponent(prev.path);
        link.dataset.doc = prev.path;
        link.append(el('small', '', '← 上一篇'));
        link.append(el('div', '', docTitle(prev)));
        readerNav.append(link);
    }
    else {
        readerNav.append(el('span', 'prev disabled', '已是第一篇'));
    }
    if (next) {
        const link = el('a', 'next');
        link.href = '#文档=' + encodeURIComponent(next.path);
        link.dataset.doc = next.path;
        link.append(el('small', '', '下一篇 →'));
        link.append(el('div', '', docTitle(next)));
        readerNav.append(link);
    }
    else {
        readerNav.append(el('span', 'next disabled', '已是最后一篇'));
    }
}
/* ============ 文档打开 ============ */
function openDocument(path, anchor) {
    const doc = docMap.get(path);
    if (!doc)
        return;
    homeView.hidden = true;
    readerView.hidden = false;
    readerPath.textContent = path;
    readerMetaChips(doc);
    readerContent.innerHTML = doc.html;
    const hasFlow = Boolean(flows[path]);
    readerDiagram.hidden = !hasFlow;
    if (hasFlow) {
        renderFlowNotice(readerDiagramNotice, flows[path], path);
        readerDiagramCanvas.replaceChildren(renderFlowSvg(flows[path]));
    }
    else {
        renderFlowNotice(readerDiagramNotice, undefined, '');
    }
    document.title = docTitle(doc) + ' · Moment 知识中枢';
    for (const link of readerTree.querySelectorAll('.reader-doc-link')) {
        const target = link.dataset.path ?? '';
        link.setAttribute('aria-current', target === path ? 'page' : 'false');
    }
    buildOutline();
    buildNav(path);
    // 带锚点时跳过回顶：先滚动到锚点，避免先回顶再平滑滚动造成跳动。
    if (!isNonEmptyString(anchor)) {
        window.scrollTo({ top: 0 });
    }
    if (isNonEmptyString(anchor)) {
        requestAnimationFrame(() => {
            const target = document.getElementById(anchor);
            if (target)
                target.scrollIntoView({ behavior: 'smooth' });
        });
    }
}
function showHome() {
    readerView.hidden = true;
    homeView.hidden = false;
    document.title = 'Moment 知识中枢';
    window.scrollTo({ top: 0 });
}
/* ============ 路由（hash 解析整体容错） ============ */
function route() {
    let raw = location.hash.slice(1);
    try {
        raw = decodeURIComponent(raw);
    }
    catch {
        raw = '';
    }
    if (!isNonEmptyString(raw) || raw === 'home' || !raw.startsWith('文档=')) {
        showHome();
        return;
    }
    const params = new URLSearchParams(raw);
    openDocument(params.get('文档') ?? '', params.get('标题') ?? '');
}
/* ============ 主题（localStorage 读写全部容错） ============ */
const THEME_STORAGE_KEY = 'moment-docs-theme';
function readSavedTheme() {
    try {
        return localStorage.getItem(THEME_STORAGE_KEY);
    }
    catch {
        return null;
    }
}
function persistTheme(theme) {
    try {
        localStorage.setItem(THEME_STORAGE_KEY, theme);
    }
    catch {
        /* 隐私模式 / 存储禁用时静默降级 */
    }
}
function applyTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    persistTheme(next);
    const toggle = q('theme-toggle');
    toggle.textContent = next === 'dark' ? '◑' : '◐';
}
function initTheme() {
    applyTheme(readSavedTheme() ?? 'dark');
    q('theme-toggle').addEventListener('click', () => {
        const current = document.documentElement.dataset.theme;
        applyTheme(current === 'dark' ? 'light' : 'dark');
    });
}
/* ============ 阅读进度 ============ */
function initProgress() {
    const bar = q('progress');
    window.addEventListener('scroll', () => {
        if (readerView.hidden) {
            bar.style.opacity = '0';
            return;
        }
        const doc = document.documentElement;
        const max = doc.scrollHeight - window.innerHeight;
        const pct = max > 0 ? (window.scrollY / max) * 100 : 0;
        bar.style.width = pct + '%';
        bar.style.opacity = '1';
    });
}
/* ============ 键盘（`/` 聚焦搜索，Esc 清空，[ ] 翻篇） ============ */
function initKeyboard() {
    document.addEventListener('keydown', (event) => {
        if (typeof event.key !== 'string')
            return;
        const homeSearch = q('library-search');
        const activeSearch = (readerView.hidden ? homeSearch : readerSearch);
        if (event.key === '/' && document.activeElement !== activeSearch) {
            event.preventDefault();
            activeSearch.focus();
        }
        if (event.key === 'Escape' && document.activeElement === activeSearch) {
            activeSearch.value = '';
            activeSearch.dispatchEvent(new Event('input'));
            activeSearch.blur();
        }
        if (readerView.hidden)
            return;
        if (event.key === '[') {
            const link = readerNav.querySelector('a.prev');
            if (link)
                link.click();
        }
        if (event.key === ']') {
            const link = readerNav.querySelector('a.next');
            if (link)
                link.click();
        }
    });
}
/* ============ 滚动字幕（事实值全部来自已校验 facts / docs） ============ */
function renderTicker() {
    const track = q('ticker-track');
    const items = [
        { t: 'TS ' + facts.ts + ' PASSED', warn: false },
        { t: 'WEB ' + facts.web, warn: true },
        { t: 'ML ' + facts.ml + ' PASSED', warn: false },
        { t: 'V1–V4 MIGRATIONS OK', warn: false },
        { t: 'NO CHAMPION MODEL YET', warn: true },
        { t: 'DOCS ' + docs.length + ' ONLINE', warn: false },
        { t: '7 RECALL PATHS', warn: false },
        { t: 'DESIGN ≠ IMPLEMENTED', warn: true },
        { t: 'MARKDOWN IS SOURCE OF TRUTH', warn: false },
    ];
    const build = () => {
        const frag = document.createDocumentFragment();
        for (const item of items) {
            const span = el('span', 'tk' + (item.warn ? ' warn' : ''));
            span.append(el('i', ''));
            const b = document.createElement('b');
            b.textContent = item.t;
            span.append(b);
            frag.append(span);
        }
        return frag;
    };
    track.replaceChildren(build(), build());
}
/* ============ 顶栏时钟（Date 恒定有效，padStart 幂等） ============ */
function initClock() {
    const clock = q('clock');
    const tick = () => {
        const now = new Date();
        const p = (n) => {
            const s = String(n);
            return s.length >= 2 ? s : '0' + s;
        };
        clock.textContent = p(now.getHours()) + ':' + p(now.getMinutes()) + ':' + p(now.getSeconds());
    };
    tick();
    window.setInterval(tick, 1000);
}
/* ============ 滚动入场（不支持 IntersectionObserver 时直接全部显示） ============ */
function initReveal() {
    const targets = document.querySelectorAll('.plate, .stat-cell, .domain-card, .quick-card, .stage-btn, .spine-node, .sys-card, .flow-tab');
    if (typeof IntersectionObserver === 'undefined') {
        for (const node of targets)
            node.classList.add('in');
        return;
    }
    const io = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            if (!entry.isIntersecting)
                continue;
            const node = entry.target;
            const parent = node.parentElement;
            if (parent) {
                const siblings = Array.from(parent.children).filter((c) => c.classList.contains('reveal'));
                const idx = siblings.indexOf(node);
                node.style.transitionDelay = Math.min(idx * 28, 320) + 'ms';
            }
            node.classList.add('in');
            io.unobserve(node);
        }
    }, { threshold: 0.08 });
    for (const node of targets) {
        node.classList.add('reveal');
        io.observe(node);
    }
}
/* ============ 启动（每个板块独立渲染，单点失败不拖垮整页） ============ */
function safeRender(name, fn) {
    try {
        fn();
    }
    catch (error) {
        console.error('[docs-site] ' + name + ' failed:', error);
    }
}
function init() {
    if (docs.length === 0) {
        document.body.append(el('p', '', '文档数据未加载：请先在 docs/site 目录执行 npm run build。'));
        return;
    }
    safeRender('theme', initTheme);
    safeRender('ticker', renderTicker);
    safeRender('clock', initClock);
    safeRender('stats', renderStats);
    safeRender('pipeline', renderPipeline);
    safeRender('status', renderStatus);
    safeRender('facts', renderFacts);
    safeRender('domains', renderDomains);
    safeRender('quick', renderQuick);
    safeRender('library', renderLibrary);
    safeRender('flows', renderFlows);
    safeRender('tree', () => renderTree(''));
    safeRender('reveal', initReveal);
    safeRender('progress', initProgress);
    safeRender('keyboard', initKeyboard);
    const librarySearch = q('library-search');
    librarySearch.addEventListener('input', () => filterLibrary(librarySearch.value));
    readerSearch.addEventListener('input', () => renderTree(readerSearch.value));
    for (const button of document.querySelectorAll('[data-home]')) {
        button.addEventListener('click', () => {
            location.hash = 'home';
        });
    }
    document.addEventListener('click', (event) => {
        const target = event.target;
        if (target === null || typeof target.closest !== 'function')
            return;
        const link = target.closest('[data-doc]');
        if (link === null)
            return;
        const path = link.dataset.doc;
        if (!isNonEmptyString(path) || !docMap.has(path))
            return;
        event.preventDefault();
        location.hash = '文档=' + encodeURIComponent(path);
    });
    window.addEventListener('hashchange', route);
    route();
}
init();
