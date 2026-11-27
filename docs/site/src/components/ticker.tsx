/**
 * @file ticker.tsx
 * @brief 滚动播报组件：状态信息的横向滚动条。
 * @description CSS 动画驱动的无缝滚动；内容更新时重置动画避免跳动。
 */
'use client';

/**
 * 顶栏事实条（Ticker）。
 * 派生项：facts / 文档数 / 召回数（pipeline 召回阶段 sub 的召回名数量）。
 * 人工策划项见 MANUAL_ITEMS：每条有事实来源标注（01-项目手册 或站点原则），
 * 若事实过时先更新数据源，不要只改本文件文案。
 * CSS 动画滚动（见 globals.css .ticker-track），内容不足时自动不滚动。
 */
import { siteData } from '@/lib/site-data';
import type { Facts } from '@/lib/types';

/**
 * 人工策划标语（5 条，来源见各条注释）：
 * - V1–V4 MIGRATIONS OK：01-项目手册/04-数据库迁移.md（V1–V4 迁移契约与故障处理）
 * - NO CHAMPION MODEL YET：01-项目手册/02-实现状态.md 与 08-训练管道.md
 *   （shadow/canary 阶段，尚未有人工审批的 champion）
 * - DESIGN ≠ IMPLEMENTED：全站原则，04-设计规范 是目标设计而非实现记录
 * - MARKDOWN IS SOURCE OF TRUTH：全站事实源原则（01-项目手册/02-实现状态.md）
 * - 7 RECALL PATHS：由 pipeline 召回阶段派生，见 factItems()
 */
const MANUAL_ITEMS = [
  { text: 'V1–V4 MIGRATIONS OK', warn: false },
  { text: 'NO CHAMPION MODEL YET', warn: true },
  { text: 'DESIGN ≠ IMPLEMENTED', warn: true },
  { text: 'MARKDOWN IS SOURCE OF TRUTH', warn: false },
];

function factItems(
  facts: Facts,
  documentCount: number,
  recallCount: number,
): Array<{ text: string; warn: boolean }> {
  return [
    { text: `TS ${facts.ts} PASSED`, warn: false },
    { text: `WEB ${facts.web}`, warn: true },
    { text: `ML ${facts.ml} PASSED`, warn: false },
    { text: `DOCS ${documentCount} ONLINE`, warn: false },
    ...MANUAL_ITEMS,
    { text: `${recallCount} RECALL PATHS`, warn: false },
  ];
}

export function Ticker(): React.ReactElement {
  // WHY: 与 page.tsx 同一派生逻辑（pipeline 召回阶段 sub 的召回名数量）。
  const recallStage = siteData.pipeline.find((stage) => stage.name.includes('召回'));
  const recallCount = recallStage ? recallStage.sub.split(' · ').length : 0;
  const items = factItems(siteData.facts, siteData.totals.documents, recallCount);
  return (
    <div className="ticker" aria-hidden="true">
      <div className="ticker-track">
        {[0, 1].map((copy) => (
          <div className="ticker-run" key={copy}>
            {items.map((item) => (
              <span className={`tk${item.warn ? ' warn' : ''}`} key={`${copy}-${item.text}`}>
                <i />
                <b>{item.text}</b>
              </span>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
