/**
 * @file next.config.ts
 * @brief Next.js 应用配置：运行时目录、workspace 根、图片白名单与后端代理。
 * @description 集中管理前端运行时目录（distDir）、Turbopack workspace 根与
 *          后端代理规则，确保 dev/start 使用相同资源路径。remotePatterns 是图片
 *          来源白名单；rewrites 只在服务端代理 /api 与 /media，浏览器侧通过同源
 *          相对路径请求，避免环境值分叉。BACKEND_ORIGIN/NEXT_DIST_DIR 环境变量
 *          支持隔离验收栈覆盖默认值。
 */
import type { NextConfig } from "next";
import path from "node:path";

// Next 配置把前端运行时目录、workspace 根和后端代理集中管理，确保 dev/start
// 使用相同的资源路径。remotePatterns 是图片来源白名单；rewrites 只在服务端
// 代理 /api 与 /media，浏览器侧通过同源相对路径请求，避免环境值分叉。
const backendOrigin = process.env.BACKEND_ORIGIN || "http://localhost:8082";
const distDir = process.env.NEXT_DIST_DIR?.trim() || ".next-runtime";

const nextConfig: NextConfig = {
  // 使用专用缓存目录，避开旧 .next 中已损坏的 Turbopack manifest。
  // 验收可通过 NEXT_DIST_DIR 使用隔离目录，避免与常驻 dev server 互相覆盖。
  distDir,
  // pnpm 将依赖链接到 frontend/node_modules；Turbopack 根必须覆盖整个
  // workspace，否则会把 next/react 的真实路径判定为项目目录之外。
  turbopack: {
    root: path.join(import.meta.dirname, "../.."),
  },
  images: {
    remotePatterns: [
      { protocol: "http", hostname: "localhost", port: "9000" },
      { protocol: "http", hostname: "localhost", port: "8082" },
      { protocol: "https", hostname: "picsum.photos" },
    ],
  },
  async rewrites() {
    // 服务端代理和浏览器 API client 必须指向同一套后端环境。本地默认使用 8082
    // （backend/ts-app），隔离验收栈可通过 BACKEND_ORIGIN 覆盖完整 origin，避免把端口写死在路由规则中。
    return [
      {
        source: "/api/:path*",
        destination: `${backendOrigin}/api/:path*`,
      },
      {
        source: "/media/:path*",
        destination: `${backendOrigin}/media/:path*`,
      },
    ];
  },
};

export default nextConfig;
