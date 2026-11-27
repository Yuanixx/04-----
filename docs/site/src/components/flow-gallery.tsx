/**
 * @file flow-gallery.tsx
 * @brief 流程图画廊组件：多张流程图的浏览容器。
 * @description 键盘/按钮切换当前图；切换时保持缩放状态，空集合整块隐藏。
 */
'use client';

/**
 * 流程图谱：标签页 + 说明条 + SVG。
 * activeFlow 越界自动收拢到可用范围内（标签页列表来自 flowOrder）。
 */
import { useState } from 'react';
import { FlowDiagram } from '@/components/flow-diagram';
import { siteData } from '@/lib/site-data';
import type { FlowJson } from '@/lib/types';

function FlowNotice({ flow }: { flow: FlowJson | undefined }): React.ReactElement | null {
  const notice = flow?.meta.notice;
  if (!notice) return null;
  const docPath = notice.link.href.replace(/^\.\.\//, '');
  return (
    <p className="flow-notice">
      <b>{notice.label}：</b>
      {notice.text}
      <a href={`/docs/${docPath.replace(/\.md$/, '').replaceAll('/', '--')}`}> → {notice.link.label}</a>
    </p>
  );
}

export function FlowGallery(): React.ReactElement {
  const [activeIndex, setActiveIndex] = useState(0);
  const available = siteData.flowOrder;
  if (available.length === 0) {
    return <p className="flow-notice">流程图数据缺失：请先运行 npm run data。</p>;
  }
  const safeIndex = Math.min(activeIndex, available.length - 1);
  const activePath = available[safeIndex] ?? available[0] ?? '';
  const activeFlow = activePath ? siteData.flows[activePath] : undefined;
  if (!activeFlow) {
    return <p className="flow-notice">流程图数据缺失：请先运行 npm run data。</p>;
  }

  return (
    <div className="flow-gallery">
      <div className="flow-tabs" role="tablist" aria-label="流程图选择">
        {available.map((docPath, index) => (
          <button
            type="button"
            key={docPath}
            className={`flow-tab${index === safeIndex ? ' active' : ''}`}
            role="tab"
            aria-selected={index === safeIndex}
            onClick={() => setActiveIndex(index)}
          >
            {siteData.flowLabels[docPath] ?? docPath.split('/').pop()}
          </button>
        ))}
      </div>
      <FlowNotice flow={activeFlow} />
      <div className="flow-frame" key={activePath}>
        <FlowDiagram flow={activeFlow} idPrefix={`gallery-${safeIndex}`} />
      </div>
      <div className="flow-legend">
        <span className="flegend-frontend">
          <i />
          前端
        </span>
        <span className="flegend-backend">
          <i />
          后端
        </span>
        <span className="flegend-database">
          <i />
          存储
        </span>
        <span className="flegend-messagebus">
          <i />
          消息
        </span>
        <span className="flegend-security">
          <i />
          安全
        </span>
        <span className="flow-legend-note">实线 = 当前实现 · 虚线 = 异步 / 规划</span>
      </div>
    </div>
  );
}
