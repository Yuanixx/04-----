/**
 * @file formatters.ts
 * @brief 笔记详情页展示格式化纯函数（计数/时间/坐标）。
 * @description 把原始数值转换为中文可读文本（万级缩写、相对时间）；全部为纯函数便于复用与回归验证，禁止在此发起请求。
 */
/** 详情页展示格式化：相对时间与计数缩写，纯函数无副作用。 */

/**
 * 把 ISO 时间渲染为中文相对时间；超过 7 天退回绝对日期，
 * 避免旧笔记显示"300 天前"这类难以感知的信息。
 */
export function formatTime(iso: string): string {
  const date = new Date(iso);
  const diff = Date.now() - date.getTime();
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (hours < 24) return `${hours} 小时前`;
  if (days < 7) return `${days} 天前`;
  return date.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

/** 计数缩写：万级用 w、千级用 k，与中文社区习惯一致；负数/小数原样输出。 */
export function formatCount(count: number): string {
  if (count >= 10000) return `${(count / 10000).toFixed(1)}w`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}
