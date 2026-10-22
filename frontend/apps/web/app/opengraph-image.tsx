/**
 * @file opengraph-image.tsx
 * @brief OpenGraph 分享图生成：Next 元数据图像路由。
 * @description 以 ImageResponse 动态绘制站点分享图；保持轻量避免构建期开销。
 */
/**
 * Open Graph 元数据图片路由（opengraph-image）。
 *
 * 页面角色：App Router 约定文件，为首页生成 /opengraph-image 端点，
 * 供社交平台抓取 og:image。
 *
 * 上游：createSocialImage（social-card.tsx）提供图像与元信息常量。
 * 下游：Facebook/X/IM 内置浏览器等抓取器读取 alt/size/contentType 三个导出。
 *
 * 关键设计决策：三个导出直接转发 social-card 常量——OG 与 Twitter 卡共用
 * 单一事实源，改品牌图只需改 social-card 一处。
 *
 * 特殊约束：alt/size/contentType 的导出名是框架约定，不可重命名。
 */

import {
  createSocialImage,
  SOCIAL_IMAGE_ALT,
  SOCIAL_IMAGE_SIZE,
  SOCIAL_IMAGE_TYPE,
} from "./social-card";

export const alt = SOCIAL_IMAGE_ALT;
export const size = SOCIAL_IMAGE_SIZE;
export const contentType = SOCIAL_IMAGE_TYPE;

/**
 * 生成 og:image 内容。
 *
 * @returns 复用 createSocialImage 的 1200x630 PNG；无副作用。
 */
export default function OpenGraphImage() {
  return createSocialImage();
}
