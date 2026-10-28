/**
 * @file App.tsx
 * @brief 管理台应用根组件：路由表与登录态门卫。
 * @description 未登录仅可达登录页；已登录渲染侧边导航与各 feature 页路由。路由切换保留页面级状态。
 */
/**
 * Moment 运营后台的会话与页面编排层。
 *
 * 壳层只管理认证、导航和退出；各业务页面独立请求数据，并通过 lazy import 按访问加载，
 * 避免登录页或首个看板把配置、审核、用户和实验代码一并解析。
 */
import { lazy, Suspense, useEffect, useState } from "react";
import {
  App as AntApp,
  Button,
  ConfigProvider,
  Layout,
  Menu,
  Space,
  Spin,
  Tag,
  Typography,
} from "antd";
import {
  AuditOutlined,
  DashboardOutlined,
  ExperimentOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  SettingOutlined,
  TeamOutlined,
  UserOutlined,
} from "@ant-design/icons";
import {
  AUTH_EXPIRED_EVENT,
  ApiError,
  adminApi,
  clearSession,
  errorMessage,
  hasAdminSession,
  readStoredProfile,
} from "./api";
import { ADMIN_DESIGN } from "./shared/adminUi";
import "./styles.css";

const LoginPage = lazy(() => import("./features/auth/LoginPage"));
const DashboardPage = lazy(() => import("./features/dashboard/DashboardPage"));
const ConfigPage = lazy(() => import("./features/config/ConfigPage"));
const AuditPage = lazy(() => import("./features/audit/AuditPage"));
const UsersPage = lazy(() => import("./features/users/UsersPage"));
const ExperimentsPage = lazy(
  () => import("./features/experiments/ExperimentsPage"),
);

const { Header, Sider, Content } = Layout;
const { Title } = Typography;

type PageKey = "dashboard" | "config" | "audit" | "users" | "experiments";

const menuItems = [
  { key: "dashboard", icon: <DashboardOutlined />, label: "数据看板" },
  { key: "config", icon: <SettingOutlined />, label: "推荐配置" },
  { key: "audit", icon: <AuditOutlined />, label: "审核管理" },
  { key: "users", icon: <TeamOutlined />, label: "用户管理" },
  { key: "experiments", icon: <ExperimentOutlined />, label: "A/B 实验" },
];

const pageTitles: Record<PageKey, string> = {
  dashboard: "数据看板",
  config: "推荐配置",
  audit: "审核管理",
  users: "用户管理",
  experiments: "A/B 实验",
};

/** lazy chunk 下载期间保持稳定占位，避免页面区域突然收缩。 */
function PageLoading({ fullScreen = false }: { fullScreen?: boolean }) {
  return (
    <div
      style={{
        minHeight: fullScreen ? "100vh" : "50vh",
        display: "grid",
        placeItems: "center",
      }}
    >
      <Spin size="large" />
    </div>
  );
}

/** 将当前导航键映射到对应 lazy 页面，并只向用户页传递会话用户 ID。 */
function CurrentPage({
  page,
  currentUserId,
}: {
  page: PageKey;
  currentUserId: number | null;
}) {
  switch (page) {
    case "config":
      return <ConfigPage />;
    case "audit":
      return <AuditPage />;
    case "users":
      return <UsersPage currentUserId={currentUserId} />;
    case "experiments":
      return <ExperimentsPage />;
    default:
      return <DashboardPage />;
  }
}

/** 已认证状态下的后台布局与页面切换容器。 */
function AdminShell({ onLoggedOut }: { onLoggedOut: () => void }) {
  const { message } = AntApp.useApp();
  const [currentPage, setCurrentPage] = useState<PageKey>("dashboard");
  const [collapsed, setCollapsed] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const profile = readStoredProfile();

  const logout = async () => {
    // 无论服务端登出是否成功，finally 都清本地凭证并回到登录页；401 不重复告警。
    setLoggingOut(true);
    try {
      await adminApi.logout();
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) {
        message.warning(
          `服务端登出失败，本地凭证仍会清除：${errorMessage(error)}`,
        );
      }
    } finally {
      clearSession();
      setLoggingOut(false);
      onLoggedOut();
    }
  };

  return (
    <Layout className="admin-layout">
      <Sider
        theme="light"
        width={232}
        collapsedWidth={72}
        collapsible
        trigger={null}
        collapsed={collapsed}
        breakpoint="lg"
        onBreakpoint={setCollapsed}
        className="admin-sider"
      >
        <div className={`admin-logo ${collapsed ? "collapsed" : ""}`}>
          {collapsed ? "M" : "Moment · 运营"}
        </div>
        <Menu
          mode="inline"
          selectedKeys={[currentPage]}
          items={menuItems}
          onClick={({ key }) => setCurrentPage(key as PageKey)}
        />
      </Sider>
      <Layout style={{ background: ADMIN_DESIGN.colorBg }}>
        <Header className="admin-header">
          <Space>
            <Button
              type="text"
              aria-label={collapsed ? "展开导航" : "收起导航"}
              icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              onClick={() => setCollapsed((value) => !value)}
            />
            <Title level={4}>{pageTitles[currentPage]}</Title>
          </Space>
          <Space>
            <Tag color="geekblue">
              <UserOutlined /> {profile?.nickname || "运营管理员"}
            </Tag>
            <Button
              icon={<LogoutOutlined />}
              onClick={() => void logout()}
              loading={loggingOut}
            >
              退出
            </Button>
          </Space>
        </Header>
        <Content className="admin-content">
          <Suspense fallback={<PageLoading />}>
            <CurrentPage
              page={currentPage}
              currentUserId={profile?.id ?? null}
            />
          </Suspense>
        </Content>
      </Layout>
    </Layout>
  );
}

/** 根据会话状态在登录页和后台壳之间切换。 */
function Application() {
  const [authenticated, setAuthenticated] = useState(hasAdminSession);

  useEffect(() => {
    // API client 收到 401 会广播事件，壳层立即退回登录而不是继续渲染旧管理员数据。
    const expire = () => setAuthenticated(false);
    window.addEventListener(AUTH_EXPIRED_EVENT, expire);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, expire);
  }, []);

  return authenticated ? (
    <AdminShell onLoggedOut={() => setAuthenticated(false)} />
  ) : (
    <Suspense fallback={<PageLoading fullScreen />}>
      <LoginPage onAuthenticated={() => setAuthenticated(true)} />
    </Suspense>
  );
}

/** 注入 Ant Design 主题并渲染整个后台应用。 */
export default function App() {
  return (
    <ConfigProvider
      theme={{
        token: {
          colorPrimary: ADMIN_DESIGN.colorPrimary,
          borderRadius: 8,
          fontFamily: ADMIN_DESIGN.fontFamily,
        },
      }}
    >
      <AntApp>
        <Application />
      </AntApp>
    </ConfigProvider>
  );
}
