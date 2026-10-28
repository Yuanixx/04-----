/**
 * @file main.tsx
 * @brief 管理台引导入口：挂载 React 根节点与全局样式。
 * @description createRoot 挂载 App；StrictMode 下运行以便开发期暴露副作用问题。
 */
/** Vite 入口：只负责把 React 根挂载到 index.html，业务认证和路由由 App 管理。 */
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";

/** 严格模式下挂载运营后台根组件；开发期双调渲染用于暴露副作用，属预期行为。 */
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
