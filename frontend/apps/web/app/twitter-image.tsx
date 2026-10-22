/**
 * @file twitter-image.tsx
 * @brief Twitter 分享图生成：Next 元数据图像路由。
 * @description 与 opengraph-image 同源的卡片图输出，适配 Twitter 尺寸要求。
 */
/**
 * Twitter/X 卡片图片路由（twitter-image）。
 *
 * 页面角色：App Router 约定文件，为首页生成 twitter:image 端点。
 *
 * 上游：createSocialImage（social-card.tsx）提供图像与元信息常量。
 * 下游：X/Twitter 抓取器读取 alt/size/contentType 三个导出。
 *
 * 关键设计决策：与 opengraph-image 共用同一张品牌图。X 在缺少 twitter:image 时
 * 本会回退 og:image，但显式提供可避免部分旧客户端回退失效。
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
 * 生成 twitter:image 内容。
 *
 * @returns 复用 createSocialImage 的 1200x630 PNG；无副作用。
 */
export default function TwitterImage() {
  return createSocialImage();
}
