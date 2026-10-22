/**
 * @file page.tsx
 * @brief 发布页入口：组合编辑器/图片/头部组件。
 * @description 挂载发布表单状态 hook 并分发到子组件；发布成功后跳转笔记详情。
 */
"use client";

// 客户端组件标记：表单状态、文件上传均依赖浏览器 API，不做服务端渲染逻辑。
import { PublishPageView } from "./publish-page-view";
import { usePublishForm } from "./use-publish-form";

/**
 * 发布路由入口；表单状态和视图拆开，避免路由文件承担上传细节。
 *
 * 数据流：usePublishForm（状态编排）
 *   → PublishPageView（纯展示，按 controller 分区渲染）。
 * 路由文件只做"取控制器 + 传视图"，方便单测与复用。
 */
export default function PublishPage() {
  // form 是聚合后的完整控制器：草稿字段 + 上传队列 + 提交状态。
  const form = usePublishForm();
  return <PublishPageView form={form} />;
}
