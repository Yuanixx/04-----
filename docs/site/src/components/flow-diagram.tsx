/**
 * @file flow-diagram.tsx
 * @brief 流程图组件：SVG 绘制的节点-连线图。
 * @description props 为几何数据（节点坐标与边）；纯受控渲染不含布局计算，布局由 flow-geometry 生成。
 */
'use client';

/**
 * 流程图 SVG 渲染器（React 版，语义与旧原生版完全一致）。
 *
 * 职责：把构建期产出的可信 FlowJson 渲染为自绘 SVG 流程图，包含
 *       网格线、泳道/阶段标题、分组高亮框、节点盒与连接边。
 * 在门户中的角色：首页流程图谱（flow-gallery 标签页）与阅读器内嵌图
 *                 共用的渲染核心；同页可能同时挂载多个实例。
 * 数据来源与消费方：消费构建期已校验的 FlowJson（scripts/build-data.ts
 *                 产出，经 site-data 单例下发）；产出纯展示 SVG，
 *                 不向外部暴露回调或状态。
 * 关键设计决策：
 * - 坐标系：SVG 用户坐标，原点在左上、y 轴向下；布局为均匀网格——
 *   workflow 是"泳道行 × 逻辑列"，dataflow 是"阶段列 × 自由行"；
 *   节点中心 = pad + 格号 × 格距 + 半格。
 * - 缩放：不做 JS 级 pan/zoom，整图经 viewBox + CSS 容器等比缩放，
 *   任意容器宽度下不破版。
 * - 悬停：每个节点内嵌 <title>，由浏览器提供原生 tooltip，
 *   不引入任何鼠标事件监听。
 * - 兼容：flows 字段优先于 edges（新旧字段名迁移期并存）。
 * 约束（勿改的对外契约）：fnode / fn-* / fedge / fedge-* / fgroup /
 * flow-header / flow-lane 类名、m-accent / m-ink / m-muted marker、
 * workflow（泳道+列）/ dataflow（阶段+行）两种布局、全部数值 clamp
 * ——globals.css 与文档脚本依赖这些名字。
 * WHY: 流程图 JSON 在构建期已完成形状校验与 clamp（Boundary），
 * 本组件直接消费可信 FlowJson，渲染层不再做运行时验证。
 */

import { useId } from 'react';
import type { FlowEdge, FlowGroup, FlowJson, FlowNode } from '@/lib/types';
import { clampInt, toFiniteNumber } from '@/lib/flow-geometry';

// 网格行列上限：防止脏数据把 viewBox 撑到失控（真实流程图远小于此规模）。
const MAX_GRID = 64;
// 节点类型白名单：决定 fn-* 配色类；白名单外的值回落 backend 样式。
const FLOW_NODE_TYPES = new Set(['backend', 'database', 'frontend', 'messagebus', 'security']);
// 边样式变体白名单：default/dashed/emphasis/return，非法值回落 default。
const FLOW_EDGE_VARIANTS = new Set(['default', 'dashed', 'emphasis', 'return']);

/**
 * 布局几何快照：flowGeometry() 的产物，后续所有坐标换算的唯一依据。
 * 全部数值已经过 clamp，可安全参与乘法而无需二次校验。
 */
interface FlowGeometry {
  /** true = dataflow 布局（阶段列×自由行）；false = workflow（泳道行×列）。 */
  isData: boolean;
  /** 网格总列数：dataflow 取 stages 数与节点 stage 最大值的较大者。 */
  nCols: number;
  /** 网格总行数：workflow 为泳道数，dataflow 为节点 row 最大值+1。 */
  nRows: number;
  /** 泳道 id → 行号映射（仅 workflow 使用；首次出现序即行序）。 */
  laneIdx: Map<string, number>;
  /** 单元格宽（px）：列间距，dataflow 刻意更紧凑。 */
  cellW: number;
  /** 单元格高（px）：行间距。 */
  cellH: number;
  /** 节点盒宽（px）：小于 cellW，格间留出连线空隙。 */
  boxW: number;
  /** 节点盒高（px）。 */
  boxH: number;
  /** 画布左留白：workflow 需约 132px 给左侧泳道标题让位。 */
  padL: number;
  /** 画布上留白：给顶部阶段/分相标题带让位。 */
  padT: number;
  /** viewBox 总宽（含右侧收尾余量），clamp 到 [60, 16000]。 */
  width: number;
  /** viewBox 总高（workflow 底部额外预留回边绕行空间）。 */
  height: number;
}

/**
 * 计算流程图网格几何（布局算法入口）。
 *
 * 功能：按布局模式推导行列规模并换算全部尺寸常量。行列数取
 *       "声明段（stages/lanes）"与"节点实际坐标最大值"的较大者，
 *       保证越界节点也落得进画布；最终整体 clamp 到 MAX_GRID。
 * 参数：flow 可信 FlowJson（构建期已校验形状）。
 * 返回：FlowGeometry 几何快照。
 * 副作用：无（纯函数）。
 * 抛错：无。
 */
export function flowGeometry(flow: FlowJson): FlowGeometry {
  const isData = flow.diagram_type === 'dataflow';
  const laneList = flow.lanes ?? [];
  const laneIdx = new Map<string, number>();
  for (const lane of laneList) {
    // 重复泳道 id 只保留首个位置，后续同名泳道并入同一行。
    if (!laneIdx.has(lane.id)) laneIdx.set(lane.id, laneIdx.size);
  }
  const nodes = flow.nodes;
  // dataflow 列数以 stages 声明为基数；workflow 无声明段，至少一列。
  let nCols = isData ? (flow.stages?.length ?? 0) : 1;
  let nRows = isData ? 1 : Math.max(1, laneIdx.size);
  for (const node of nodes) {
    if (isData) {
      nRows = Math.max(nRows, clampInt(toFiniteNumber(node.row, 0), 0, MAX_GRID) + 1);
    } else {
      nCols = Math.max(nCols, clampInt(toFiniteNumber(node.col, 0), 0, MAX_GRID) + 1);
    }
  }
  nCols = clampInt(nCols, 1, MAX_GRID);
  nRows = clampInt(nRows, 1, MAX_GRID);
  // 格距/盒尺寸为视觉调参定值：dataflow 更紧凑（盒小、格距小）；
  // workflow 左留白 132px 供泳道标题右对齐，上留白容纳阶段标题带。
  const cellW = isData ? 218 : 226;
  const cellH = isData ? 122 : 156;
  const boxW = isData ? 172 : 204;
  const boxH = isData ? 54 : 62;
  const padL = isData ? 26 : 132;
  const padT = isData ? 70 : 66;
  // 右侧 +36 为收尾余量；workflow 底部 +108 预留回边下探深度（74）与标签空间。
  const width = clampInt(padL + nCols * cellW + 36, 60, 16000);
  const height = clampInt(padT + nRows * cellH + (isData ? 34 : 108), 60, 16000);
  return { isData, nCols, nRows, laneIdx, cellW, cellH, boxW, boxH, padL, padT, width, height };
}

/**
 * 节点所在列号（0 起，clamp 到有效列区间）。
 * dataflow 读 stage 字段，workflow 读 col 字段；缺省/非法回落 0 列。
 */
function nodeColumn(node: FlowNode, geometry: FlowGeometry): number {
  if (geometry.isData) return clampInt(toFiniteNumber(node.stage, 0), 0, geometry.nCols - 1);
  return clampInt(toFiniteNumber(node.col, 0), 0, geometry.nCols - 1);
}

/**
 * 节点所在行号（0 起，clamp 到有效行区间）。
 * dataflow 直接读 row；workflow 先查泳道映射，查不到才回落 row 字段
 * ——泳道归属优先于显式行号，保证节点始终落在其声明的泳道行。
 */
function nodeRow(node: FlowNode, geometry: FlowGeometry): number {
  if (geometry.isData) return clampInt(toFiniteNumber(node.row, 0), 0, geometry.nRows - 1);
  const laneIndex = node.lane !== undefined ? geometry.laneIdx.get(node.lane) : undefined;
  if (laneIndex !== undefined) return clampInt(laneIndex, 0, geometry.nRows - 1);
  return clampInt(toFiniteNumber(node.row, 0), 0, geometry.nRows - 1);
}

/** 节点中心像素坐标：pad + 格号×格距 + 半格；节点盒以此为中心绘制。 */
function nodeCenter(node: FlowNode, geometry: FlowGeometry): { x: number; y: number } {
  return {
    x: geometry.padL + nodeColumn(node, geometry) * geometry.cellW + geometry.cellW / 2,
    y: geometry.padT + nodeRow(node, geometry) * geometry.cellH + geometry.cellH / 2,
  };
}

/** 边样式变体守卫：白名单外的值（含 undefined）一律回落 default。 */
function edgeVariant(variant: string | undefined): string {
  return variant !== undefined && FLOW_EDGE_VARIANTS.has(variant) ? variant : 'default';
}

/** 一条边的渲染结果：路径 d 属性与标签锚点坐标。 */
interface EdgePath {
  /** SVG path 的 d 字符串（贝塞尔曲线或正交折线）。 */
  d: string;
  /** 边标签锚点 x。 */
  labelX: number;
  /** 边标签锚点 y。 */
  labelY: number;
}

/**
 * 计算边的路径与标签位置。
 *
 * 回边（variant=return 或任一端方位为 bottom）：从盒底出发，用三次
 * 贝塞尔下探到两端点更低者下方 74px 处绕行，避免穿过中间节点；
 * 标签挂在弧底下方 16px。
 *
 * 其余边走正交折线：沿主位移方向把起止点收到盒边缘（|dx|>2 判为横向、
 * |dy|>2 判为纵向、否则视为同格垂直短边），在中点 x 处折拐成 Z 形；
 * 垂直段的标签右移 14px 避让线体，水平段标签上移 8px。
 */
function edgePath(
  from: { x: number; y: number },
  to: { x: number; y: number },
  geometry: FlowGeometry,
  edge: FlowEdge,
): EdgePath {
  const isReturn = edge.variant === 'return' || edge.fromSide === 'bottom' || edge.toSide === 'bottom';
  if (isReturn) {
    const depth = Math.max(from.y, to.y) + 74;
    return {
      d: `M ${from.x} ${from.y + geometry.boxH / 2} C ${from.x} ${depth}, ${to.x} ${depth}, ${to.x} ${
        to.y + geometry.boxH / 2
      }`,
      labelX: (from.x + to.x) / 2,
      labelY: depth + 16,
    };
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  let sx = from.x;
  let sy = from.y;
  let tx = to.x;
  let ty = to.y;
  if (Math.abs(dx) > 2) {
    sx += Math.sign(dx) * (geometry.boxW / 2);
    tx -= Math.sign(dx) * (geometry.boxW / 2);
  } else if (Math.abs(dy) > 2) {
    sy += Math.sign(dy) * (geometry.boxH / 2);
    ty -= Math.sign(dy) * (geometry.boxH / 2);
  } else {
    sy += geometry.boxH / 2;
    ty -= geometry.boxH / 2;
  }
  const mx = (sx + tx) / 2;
  const vertical = Math.abs(sx - tx) < 2;
  return {
    d: `M ${sx} ${sy} L ${mx} ${sy} L ${mx} ${ty} L ${tx} ${ty}`,
    labelX: vertical ? mx + 14 : mx,
    labelY: vertical ? (sy + ty) / 2 + 4 : (sy + ty) / 2 - 8,
  };
}

/**
 * 生成箭头 marker 定义（三种主题色各一枚）。
 *
 * WHY 需要 prefix：SVG 的 id 在整个文档内全局唯一，首页图库与阅读器
 * 可能同时挂载多个实例，不加前缀会互相覆盖 marker 导致箭头丢失。
 * 颜色取 CSS 变量，明暗主题切换时箭头随动；orient 用
 * auto-start-reverse 以兼容未来可能出现的双向边。
 */
function markerDefs(prefix: string): React.ReactElement {
  // [marker 名, 颜色变量]：accent=强调主链、ink=常规实线、muted=弱化虚线/回边。
  const markers: Array<[string, string]> = [
    ['m-accent', 'var(--accent)'],
    ['m-ink', 'var(--ink)'],
    ['m-muted', 'var(--faint)'],
  ];
  return (
    <defs>
      {markers.map(([id, color]) => (
        <marker
          key={id}
          id={`${prefix}-${id}`}
          viewBox="0 0 10 10"
          refX="8"
          refY="5"
          markerWidth="6.5"
          markerHeight="6.5"
          orient="auto-start-reverse"
        >
          <path d="M 0 1 L 9 5 L 0 9 z" fill={color} />
        </marker>
      ))}
    </defs>
  );
}

/**
 * 流程图 SVG 渲染主组件。
 *
 * 功能：按"网格线 → 分组框 → 标题 → 边 → 节点"顺序分层绘制；
 *       节点最后绘制使其压在边端点之上，视觉上边"插入"盒内。
 * 参数：flow 可信 FlowJson；undefined 时渲染空 viewBox 占位（含
 *       aria 提示，不抛错）。idPrefix 可选——SVG marker id 文档全局
 *       唯一，多实例必须显式传前缀（如 gallery-0），缺省用 useId()。
 * 返回：svg.flow-svg 元素。
 * 副作用：无（纯渲染；悬停提示由节点内 <title> 原生提供）。
 * 抛错：无。
 */
export function FlowDiagram({
  flow,
  idPrefix,
}: {
  flow: FlowJson | undefined;
  idPrefix?: string;
}): React.ReactElement {
  const fallbackId = useId();
  const prefix = idPrefix ?? fallbackId;
  if (!flow) {
    return (
      <svg className="flow-svg" viewBox="0 0 0 0" role="img" aria-label="流程图数据缺失">
        <text x="0" y="0">
          流程图数据缺失
        </text>
      </svg>
    );
  }

  const geometry = flowGeometry(flow);
  // 一次性预计算所有节点中心，边绘制直接查表，避免 O(节点×边) 重复换算。
  const centerById = new Map<string, { x: number; y: number }>();
  for (const node of flow.nodes) {
    centerById.set(node.id, nodeCenter(node, geometry));
  }

  // 背景网格：竖线两种模式都画；横线仅 workflow 画（dataflow 自由行
  // 没有行语义，画横线反而暗示了不存在的行边界）。
  const gridLines: React.ReactElement[] = [];
  for (let c = 0; c <= geometry.nCols; c += 1) {
    const x = geometry.padL + c * geometry.cellW;
    gridLines.push(
      <line
        key={`vc${c}`}
        x1={x}
        y1={geometry.padT}
        x2={x}
        y2={geometry.padT + geometry.nRows * geometry.cellH}
      />,
    );
  }
  if (!geometry.isData) {
    for (let r = 0; r <= geometry.nRows; r += 1) {
      const y = geometry.padT + r * geometry.cellH;
      gridLines.push(
        <line
          key={`hr${r}`}
          x1={geometry.padL}
          y1={y}
          x2={geometry.padL + geometry.nCols * geometry.cellW}
          y2={y}
        />,
      );
    }
  }

  // 分组高亮框：先于节点绘制，垫在底层作背景；泳道未命中则整框跳过。
  const groupElements = (flow.groups ?? []).map((group: FlowGroup) => {
    const laneIndex = group.lane !== undefined ? geometry.laneIdx.get(group.lane) : undefined;
    if (laneIndex === undefined) return null;
    const row = clampInt(laneIndex, 0, geometry.nRows - 1);
    const fromCol = clampInt(toFiniteNumber(group.fromCol, 0), 0, geometry.nCols - 1);
    const toCol = clampInt(toFiniteNumber(group.toCol, fromCol), fromCol, geometry.nCols - 1);
    const x = geometry.padL + fromCol * geometry.cellW - 5;
    const y = geometry.padT + row * geometry.cellH + 10;
    const w = (toCol - fromCol + 1) * geometry.cellW + 10;
    const h = geometry.cellH - 20;
    return (
      <g key={group.id} className="fgroup">
        <rect x={x} y={y} width={Math.max(0, w)} height={Math.max(0, h)} rx="12" />
        <text x={x + 12} y={y + 20}>
          {group.label.slice(0, 60)}
        </text>
      </g>
    );
  });

  // 顶部标题带：dataflow 逐列渲染阶段名；workflow 渲染跨列阶段带
  // （居中于 fromCol~toCol 中点）与左侧右对齐的泳道名。
  const headerElements: React.ReactElement[] = [];
  if (geometry.isData) {
    const stages = flow.stages ?? [];
    for (let i = 0; i < Math.min(geometry.nCols, stages.length); i += 1) {
      const stage = stages[i];
      if (!stage) continue;
      headerElements.push(
        <text
          key={`stage${i}`}
          className="flow-header"
          x={geometry.padL + i * geometry.cellW + geometry.cellW / 2}
          y={geometry.padT - 22}
          textAnchor="middle"
        >
          {stage.label.slice(0, 40)}
        </text>,
      );
    }
  } else {
    const phases = flow.phases ?? [];
    for (const phase of phases) {
      const fromCol = clampInt(toFiniteNumber(phase.fromCol, 0), 0, geometry.nCols - 1);
      const toCol = clampInt(toFiniteNumber(phase.toCol, fromCol), fromCol, geometry.nCols - 1);
      const mid = geometry.padL + ((fromCol + toCol) / 2 + 0.5) * geometry.cellW;
      headerElements.push(
        <text
          key={`phase${phase.id}`}
          className="flow-header"
          x={mid}
          y={geometry.padT - 22}
          textAnchor="middle"
        >
          {phase.label.slice(0, 40)}
        </text>,
      );
    }
    for (const lane of flow.lanes ?? []) {
      const laneIndex = geometry.laneIdx.get(lane.id);
      if (laneIndex === undefined) continue;
      const row = clampInt(laneIndex, 0, geometry.nRows - 1);
      headerElements.push(
        <text
          key={`lane${lane.id}`}
          className="flow-lane"
          x={geometry.padL - 14}
          y={geometry.padT + row * geometry.cellH + geometry.cellH / 2 + 4}
          textAnchor="end"
        >
          {lane.label.slice(0, 30)}
        </text>,
      );
    }
  }

  // 边数据源选择：新字段 flows 非空则优先；旧数据仅有 edges 时兜底。
  // 兼容期两字段并存，迁移完成后可移除 edges 分支。
  const edges = (() => {
    const flows = flow.flows ?? [];
    const edges = flow.edges ?? [];
    if (flows.length > 0) return flows;
    return edges;
  })();

  const edgeElements = edges.map((edge, index) => {
    const from = centerById.get(edge.from);
    const to = centerById.get(edge.to);
    if (!from || !to) return null;
    const variant = edgeVariant(edge.variant);
    const path = edgePath(from, to, geometry, edge);
    return (
      <g key={`edge${index}`} className={`fedge fedge-${variant}`}>
        <path d={path.d} markerEnd={`url(#${prefix}-${markerIdFor(variant)})`} />
        {edge.label ? (
          <text className="fedge-text" x={path.labelX} y={path.labelY}>
            {edge.label.slice(0, 36)}
          </text>
        ) : null}
      </g>
    );
  });

  // 节点绘制：截断上限保护版式——SVG 文本不自动换行，超长标签会溢出
  // 画布；<title> 提供浏览器原生悬停 tooltip（主副标签拼接），无需 JS 监听。
  const nodeElements = flow.nodes.map((node) => {
    const center = centerById.get(node.id);
    if (!center) return null;
    const type = node.type !== undefined && FLOW_NODE_TYPES.has(node.type) ? node.type : 'backend';
    const label = node.label.slice(0, 60);
    const sublabel = node.sublabel !== undefined ? node.sublabel.slice(0, 80) : undefined;
    const title = sublabel ? `${label} — ${sublabel}` : label;
    return (
      <g key={node.id} className={`fnode fn-${type}`}>
        <rect
          x={center.x - geometry.boxW / 2}
          y={center.y - geometry.boxH / 2}
          width={geometry.boxW}
          height={geometry.boxH}
          rx="7"
        />
        <rect
          className="fbar"
          x={center.x - geometry.boxW / 2}
          y={center.y - geometry.boxH / 2}
          width="4"
          height={geometry.boxH}
          rx="2"
        />
        <text className="fnode-label" x={center.x} y={sublabel ? center.y - 5 : center.y + 5}>
          {label}
        </text>
        {sublabel ? (
          <text className="fnode-sub" x={center.x} y={center.y + 15}>
            {sublabel}
          </text>
        ) : null}
        <title>{title}</title>
      </g>
    );
  });

  // 缩放由 viewBox + CSS 完成：svg 宽度随容器拉伸，内部坐标等比映射，
  // 因此本组件无需任何 resize/zoom 监听即可自适应。
  return (
    <svg
      className="flow-svg"
      viewBox={`0 0 ${geometry.width} ${geometry.height}`}
      role="img"
      aria-label={`${flow.meta.title} 流程图`}
    >
      {markerDefs(prefix)}
      <g className="flow-grid">{gridLines}</g>
      {groupElements}
      {headerElements}
      {edgeElements}
      {nodeElements}
    </svg>
  );
}

/**
 * 边样式 → 箭头 marker 映射：emphasis 用强调色（m-accent），
 * dashed/return 用弱化色（m-muted），其余用常规墨色（m-ink）。
 */
function markerIdFor(variant: string): string {
  if (variant === 'emphasis') return 'm-accent';
  if (variant === 'dashed' || variant === 'return') return 'm-muted';
  return 'm-ink';
}
