/**
 * @file status-board.tsx
 * @brief 状态板组件：任务/章节完成度的看板展示。
 * @description 按状态分列渲染条目；数据为静态产物，组件保持纯展示。
 */
/**
 * 当前状态板（服务端渲染，无交互）。
 * 数据来自实现状态文档解析结果（statusSections/statusTotals），
 * ✅/🔶/⬜ 计数与比例条全部由数据驱动。
 */
import { siteData } from '@/lib/site-data';

function symbolCounts(ok: number, partial: number, none: number): React.ReactElement {
  return (
    <span className="status-counts">
      <span className="ok">{ok} ✅</span>
      <span aria-hidden="true">·</span>
      <span className="partial">{partial} 🔶</span>
      <span aria-hidden="true">·</span>
      <span className="none">{none} ⬜</span>
    </span>
  );
}

function ratioBar(ok: number, partial: number, none: number): React.ReactElement {
  const total = ok + partial + none;
  if (total <= 0) return <span className="status-bar empty" />;
  const segments: Array<readonly [string, number]> = [
    ['sb-ok', ok],
    ['sb-partial', partial],
    ['sb-none', none],
  ];
  return (
    <span className="status-bar" aria-hidden="true">
      {segments.map(([cls, value]) =>
        value > 0 ? (
          <i key={cls} className={cls} style={{ width: `${Math.round((value / total) * 100)}%` }} />
        ) : null,
      )}
    </span>
  );
}

export function StatusBoard(): React.ReactElement {
  const totals = siteData.statusTotals;
  return (
    <div className="status-board">
      <div className="status-row total">
        <span className="sr-name">合计</span>
        {ratioBar(totals.ok, totals.partial, totals.none)}
        {symbolCounts(totals.ok, totals.partial, totals.none)}
      </div>
      {siteData.statusSections.map((section) => (
        <div className="status-row" key={section.name}>
          <span className="sr-name">{section.name}</span>
          {ratioBar(section.ok, section.partial, section.none)}
          {symbolCounts(section.ok, section.partial, section.none)}
        </div>
      ))}
      <p className="status-note">
        符号计数来自 <code>01-项目手册/02-实现状态.md</code> 的编号小节，完成度以该文档与验收矩阵为准。
      </p>
    </div>
  );
}
