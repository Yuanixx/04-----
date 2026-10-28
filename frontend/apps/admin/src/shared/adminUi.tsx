/**
 * @file adminUi.tsx
 * @brief 管理台共享 UI 原子：卡片、表格、按钮与状态徽标。
 * @description 无业务逻辑的展示原子组件；统一视觉规范供各 feature 页复用。
 */
import type { CSSProperties, ReactNode } from "react";
import { Card, Space, Statistic, Typography, type TableProps } from "antd";

const { Title } = Typography;

/** 后台壳与公共组件共享的视觉令牌。 */
export const ADMIN_DESIGN = {
  colorPrimary: "#4f46e5",
  colorBg: "#f7f8fc",
  borderRadius: 12,
  fontFamily:
    'Inter, "Noto Sans SC", -apple-system, BlinkMacSystemFont, sans-serif',
};

/** 页面内容卡片的统一边框、阴影和高度。 */
export const cardStyle: CSSProperties = {
  borderRadius: ADMIN_DESIGN.borderRadius,
  border: "1px solid #eceef4",
  boxShadow: "0 2px 10px rgba(15, 23, 42, 0.04)",
  height: "100%",
};

/** 从 Ant Design 表格属性中复用列定义类型。 */
export type Columns<T> = NonNullable<TableProps<T>["columns"]>;

/** 将后端时间值格式化为中文本地时间。 */
export function formatDate(value?: string | number | null): string {
  if (value === null || value === undefined || value === "") return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleString("zh-CN", { hour12: false });
}

/** 将可选或结构化字段转换为表格可显示文本。 */
export function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** 将业务状态映射为 Ant Design 标签颜色。 */
export function statusColor(status: string): string {
  const colors: Record<string, string> = {
    ACTIVE: "green",
    BANNED: "red",
    PENDING: "gold",
    APPROVED: "green",
    REJECTED: "red",
  };
  return colors[status] || "default";
}

/** 页面标题栏，统一承载标题与右侧操作。 */
export function PageHeading({
  title,
  extra,
}: {
  title: string;
  extra?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <Title level={4}>{title}</Title>
      {extra ? <Space wrap>{extra}</Space> : null}
    </div>
  );
}

/** 展示单项运营指标及其图标的摘要卡片。 */
export function StatCard({
  title,
  value,
  suffix,
  precision,
  icon,
  color,
}: {
  title: string;
  value: number;
  suffix?: string;
  precision?: number;
  icon: ReactNode;
  color: string;
}) {
  return (
    <Card style={cardStyle}>
      <div className="stat-card">
        <Statistic
          title={title}
          value={value}
          suffix={suffix}
          precision={precision}
        />
        <div
          className="stat-icon"
          style={{ color, backgroundColor: `${color}14` }}
        >
          {icon}
        </div>
      </div>
    </Card>
  );
}
