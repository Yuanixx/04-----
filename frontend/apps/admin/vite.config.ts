import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// 管理端使用独立的 Vite 开发服务器，固定监听 3001；开发期把同源 ``/api`` 请求转发到
// 后端（backend/ts-app）的 8082 端口，从而避免浏览器 CORS 并保持 ApiClient 使用相对路径。该代理只在
// ``vite dev`` 生效，生产部署仍需由网关提供等价路由，不能把 localhost 写入构建产物。
export default defineConfig({
  plugins: [react()],
  test: {
    include: ['../../../tests/admin/**/*.test.ts'],
  },
  build: {
    rollupOptions: {
      output: {
        // React 是所有页面都会命中的稳定运行时；单独缓存它，同时让 Ant Design 的
        // Table/Form 等较重模块继续跟随 lazy 页面拆分，避免把整套 UI 依赖拉回首包。
        manualChunks(id) {
          const moduleId = id.replace(/\\/g, '/');
          if (
            moduleId.includes('/node_modules/react/')
            || moduleId.includes('/node_modules/react-dom/')
            || moduleId.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 3001,
    proxy: {
      '/api': { target: 'http://localhost:8082', changeOrigin: true },
    },
  },
});
