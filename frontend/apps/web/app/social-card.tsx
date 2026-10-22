/**
 * @file social-card.tsx
 * @brief 社交分享卡片组件：分享场景的 OG 预览内容。
 * @description 以服务端渲染产出稳定的分享摘要；不含运行时交互。
 */
import { ImageResponse } from "next/og";

/**
 * 社交分享品牌图的单一事实源（social-card）。
 *
 * 页面角色：被 opengraph-image.tsx 与 twitter-image.tsx 两个 metadata 路由复用，
 * 保证 OG 与 Twitter 卡片视觉一致。
 *
 * 上游：无外部数据，纯静态 JSX + 内联样式。
 * 下游：next/og 的 ImageResponse 在图片运行时中栅格化为 PNG 输出给抓取器。
 *
 * 关键设计决策：只用系统 sans-serif 字体与 CSS 图形，不加载远程字体/图片，
 * 构建产物自包含、渲染结果确定性可复现（利于 CDN 长缓存）；
 * 文案刻意使用英文短句，规避图片运行时缺 CJK 字体导致的空白字形。
 *
 * 特殊约束：尺寸固定 1200x630（OG/Twitter 双平台公约数），
 * 调整需同步评估两家平台的裁切表现。
 */

/** 读屏与抓取器的替代文本；描述品牌定位而非罗列视觉细节。 */
export const SOCIAL_IMAGE_ALT = "Moment - discover ideas worth saving";
/** OG/Twitter 公认安全画布 1200x630：两家链接预览均不会裁切。 */
export const SOCIAL_IMAGE_SIZE = { width: 1200, height: 630 } as const;
/** PNG 无损且两家爬虫兼容性最好；SVG/JPEG 在部分抓取器支持不稳。 */
export const SOCIAL_IMAGE_TYPE = "image/png";

/**
 * 生成 Open Graph 与 Twitter 共用的稳定品牌图。
 *
 * 图片只使用本地字体和 CSS 图形，构建与分享抓取都不依赖远程资源；英文短句避免
 * Edge 图片运行时缺少 CJK 字体时产生空白字形。
 *
 * @returns 1200x630 的 ImageResponse 实例，由 metadata 路由序列化为 PNG。
 * @sideeffect 无；纯函数，相同输入恒定输出。
 */
export function createSocialImage(): ImageResponse {
  return new ImageResponse(
    // 64/72px 内边距是安全区：部分平台对预览图做圆角/边缘裁切，留白防切字。
    <div
      style={{
        alignItems: "stretch",
        background: "#f7f6f2",
        color: "#202521",
        display: "flex",
        fontFamily: "sans-serif",
        height: "100%",
        padding: "64px 72px",
        width: "100%",
      }}
    >
      <div style={{ display: "flex", flex: 1, flexDirection: "column" }}>
        <div style={{ alignItems: "center", display: "flex", gap: 16 }}>
          <div
            style={{
              alignItems: "center",
              background: "#246b4b",
              borderRadius: 12,
              color: "#ffffff",
              display: "flex",
              fontSize: 28,
              fontWeight: 700,
              height: 56,
              justifyContent: "center",
              width: 56,
            }}
          >
            M
          </div>
          <div
            style={{
              color: "#526158",
              display: "flex",
              fontSize: 22,
              fontWeight: 700,
            }}
          >
            MOMENT COMMUNITY
          </div>
        </div>

        <div
          style={{ display: "flex", flexDirection: "column", marginTop: 76 }}
        >
          <div
            style={{
              display: "flex",
              fontSize: 88,
              fontWeight: 700,
              lineHeight: 1,
            }}
          >
            Moment
          </div>
          <div
            style={{
              color: "#59635d",
              display: "flex",
              flexDirection: "column",
              fontSize: 34,
              lineHeight: 1.35,
              marginTop: 28,
            }}
          >
            <span>Ideas worth saving.</span>
            <span>People worth following.</span>
          </div>
        </div>

        <div
          style={{
            color: "#7a827d",
            display: "flex",
            fontSize: 20,
            // marginTop:auto 把落款推到弹性容器底部，形成页脚锚点。
            marginTop: "auto",
          }}
        >
          Content discovery, shaped around real interests.
        </div>
      </div>

      {/* 右列：三张抽象“笔记卡”拼贴，暗示社区内容形态；纯 CSS 绘制零资源依赖。 */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 18,
          justifyContent: "center",
          marginLeft: 72,
          width: 360,
        }}
      >
        {/* 中间卡右对齐制造错落感；8px 白描边 + 投影模拟贴纸质感。 */}
        {[
          { color: "#d9705a", width: "82%" },
          { color: "#246b4b", width: "100%" },
          { color: "#d8ad4a", width: "70%" },
        ].map((card, index) => (
          <div
            key={card.color}
            style={{
              alignSelf: index === 1 ? "flex-end" : "flex-start",
              background: card.color,
              border: "8px solid #ffffff",
              borderRadius: 18,
              boxShadow: "0 12px 28px rgba(32, 37, 33, 0.14)",
              display: "flex",
              flexDirection: "column",
              height: 132,
              justifyContent: "flex-end",
              padding: 18,
              width: card.width,
            }}
          >
            {/* 两根半透明白条抽象示意“标题 + 正文”文本行，不承载真实文案。 */}
            <div
              style={{
                background: "rgba(255,255,255,0.92)",
                borderRadius: 4,
                display: "flex",
                height: 10,
                width: "72%",
              }}
            />
            <div
              style={{
                background: "rgba(255,255,255,0.68)",
                borderRadius: 4,
                display: "flex",
                height: 8,
                marginTop: 10,
                width: "48%",
              }}
            />
          </div>
        ))}
      </div>
    </div>,
    SOCIAL_IMAGE_SIZE,
  );
}
