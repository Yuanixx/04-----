/**
 * @file pipeline.tsx
 * @brief 管线可视化组件：推荐系统各阶段的流程呈现。
 * @description 以阶段卡片+连线表达召回→排序→重排链路；数据驱动可复用于多篇文档。
 */
'use client';

/**
 * 默认主链管线区块（7 步推荐系统主流程）。
 *
 * 职责：以"步骤条 + 详情面板"两级结构展示管线各阶段，支持点选切换。
 * 在门户中的角色：首页核心区块之一，是读者按阶段进入文档的主导航入口。
 * 数据来源与消费方：构建期产物 siteData.pipeline（scripts/build-data.ts
 *                   从受控文案解析生成）；关联文档经 findDocByPath 反查
 *                   DocData 取标题与 slug；消费方为首页读者。
 * 关键设计决策：单一 activeIndex 状态同时驱动步骤高亮与详情面板，避免
 *               两处状态失同步；详情节点以 stage.num 为 key 强制重挂载，
 *               切换步骤时旧内容的焦点/文本选区不会残留。
 * 约束：数据在构建期已校验，运行时不做防御；docs 中解析失败的路径
 *       静默隐藏——宁缺勿渲染 404 死链。
 */
import { useState } from 'react';
import Link from 'next/link';
import { findDocByPath, siteData } from '@/lib/site-data';

/**
 * 渲染可交互的管线步骤条与详情面板。
 *
 * 功能：列出全部管线步骤按钮（aria-pressed 表达选中态）；点击切换高亮，
 *       下方展示当前步编号、名称、标签、描述及关联文档链接列表。
 * 参数：无 props（全部数据来自构建期 site-data 单例）。
 * 返回：div.pipeline 区块。
 * 副作用：组件内 useState 记录选中下标（默认第 0 步）。
 * 抛错：无；pipeline 为空数组时仅渲染空列表容器。
 */
export function Pipeline(): React.ReactElement {
  // 默认选中第一步，保证首屏详情区不为空。
  const [activeIndex, setActiveIndex] = useState(0);
  const stage = siteData.pipeline[activeIndex];

  return (
    <div className="pipeline">
      <ol className="pipeline-stages">
        {siteData.pipeline.map((item, index) => (
          <li key={item.num}>
            <button
              type="button"
              className={`stage-btn${index === activeIndex ? ' active' : ''}`}
              onClick={() => setActiveIndex(index)}
              aria-pressed={index === activeIndex}
            >
              {/* num 兼作详情面板 key：切换步骤时强制重挂，避免旧焦点/选区残留。 */}
              <span className="st-num">{item.num}</span>
              <span className="st-name">{item.name}</span>
              <span className="st-sub">{item.sub}</span>
            </button>
          </li>
        ))}
      </ol>
      {stage ? (
        <div className="stage-detail" key={stage.num}>
          <h3>
            {stage.num} · {stage.name}
            <span className="stage-tag">{stage.tag}</span>
          </h3>
          <p>{stage.desc}</p>
          <div className="stage-docs">
            <span className="stage-docs-label">关联文档</span>
            {stage.docs.map((docPath) => {
              // 文档被归档/改名时反查失败：省略该链接，避免首页出现死链。
              const doc = findDocByPath(docPath);
              if (!doc) return null;
              return (
                <Link className="stage-doc" key={docPath} href={`/docs/${doc.slug}`}>
                  {doc.title}
                  <i aria-hidden="true">→</i>
                </Link>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
