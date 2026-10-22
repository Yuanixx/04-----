/**
 * @file error.tsx
 * @brief 全局错误边界组件：渲染异常兜底 UI 与重试。
 * @description 捕获子树渲染错误展示友好文案；reset 回调触发重新渲染，开发态输出堆栈日志。
 */
"use client";

// Next App Router 的 segment error boundary 必须是 Client Component。界面只展示
// 可恢复提示，不泄漏堆栈；digest 可与服务端日志关联。reset 让当前 segment 重试，
// 返回首页使用普通链接，即使客户端 router 已损坏仍可完成全页导航。

import { useEffect } from "react";

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // 控制台记录完整 Error/digest 供开发诊断；可见文案保持稳定且不暴露内部细节。
  useEffect(() => {
    console.error("Page error:", error);
  }, [error]);

  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] px-4 text-center">
      <div className="w-20 h-20 rounded-full bg-red-50 flex items-center justify-center mb-6 text-4xl">
        ⚠️
      </div>
      <h2 className="text-xl font-bold text-text-primary mb-2">出了点问题</h2>
      <p className="text-sm text-text-secondary mb-6 max-w-md">
        页面加载时遇到了错误。这可能是暂时性问题，请尝试刷新页面。
      </p>
      <div className="flex gap-3">
        <button onClick={reset} className="btn-primary text-sm !py-2 !px-5">
          重试
        </button>
        <a href="/" className="btn-secondary text-sm !py-2 !px-5">
          返回首页
        </a>
      </div>
    </div>
  );
}
