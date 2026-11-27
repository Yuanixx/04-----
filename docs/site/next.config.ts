import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // WHY: 站点内容完全由构建期数据管线生成，无运行时服务端逻辑，
  // 静态导出可部署到任意静态托管（与旧版「离线可开」承诺一致）。
  output: 'export',
  images: { unoptimized: true },
};

export default nextConfig;
