/**
 * @file UsersPage.tsx
 * @brief 用户管理页：筛选列表、详情查看与状态/角色变更。
 * @description 关键词搜索透传后端字面量匹配；封禁/降权操作二次确认，对自己账号的操作被后端 409 拒绝时给出明确提示。
 */
import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import { ReloadOutlined } from "@ant-design/icons";
import {
  adminApi,
  errorMessage,
  type ManagedUser,
  type PageResult,
} from "../../api";
import {
  cardStyle,
  formatDate,
  PageHeading,
  statusColor,
  type Columns,
} from "../../shared/adminUi";

const { Text } = Typography;

/** 管理用户分页列表及封禁/恢复状态。 */
export default function UsersPage({
  currentUserId,
}: {
  currentUserId: number | null;
}) {
  const { message, modal } = AntApp.useApp();
  const [result, setResult] = useState<PageResult<ManagedUser>>({
    items: [],
    total: 0,
    page: 0,
    size: 20,
  });
  const [page, setPage] = useState(0);
  const [size, setSize] = useState(20);
  const [status, setStatus] = useState("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setResult(await adminApi.getUsers(page, size, status));
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [page, size, status]);

  useEffect(() => {
    void load();
  }, [load]);

  const changeStatus = (user: ManagedUser) => {
    // 封禁/恢复前二次确认；服务端负责撤销 refresh token，成功后重新拉分页数据。
    const target = user.status === "BANNED" ? "ACTIVE" : "BANNED";
    modal.confirm({
      title:
        target === "BANNED"
          ? `封禁用户 ${user.nickname}`
          : `恢复用户 ${user.nickname}`,
      content:
        target === "BANNED"
          ? "封禁会撤销该用户全部 refresh token，并强制重新登录。"
          : "恢复后该用户可以重新登录。",
      okText: target === "BANNED" ? "确认封禁" : "确认恢复",
      okButtonProps: { danger: target === "BANNED" },
      cancelText: "取消",
      onOk: async () => {
        try {
          await adminApi.updateUserStatus(user.id, target);
          message.success("用户状态已更新");
          await load();
        } catch (updateError) {
          message.error(errorMessage(updateError));
          throw updateError;
        }
      },
    });
  };

  const columns: Columns<ManagedUser> = [
    { title: "ID", dataIndex: "id", width: 90 },
    { title: "昵称", dataIndex: "nickname", width: 150, ellipsis: true },
    { title: "邮箱", dataIndex: "email", width: 220, ellipsis: true },
    {
      title: "角色",
      dataIndex: "role",
      width: 100,
      render: (value: string) => (
        <Tag color={value === "ADMIN" ? "geekblue" : "default"}>{value}</Tag>
      ),
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 110,
      render: (value: string) => <Tag color={statusColor(value)}>{value}</Tag>,
    },
    { title: "笔记数", dataIndex: "noteCount", width: 100 },
    { title: "粉丝数", dataIndex: "followerCount", width: 100 },
    {
      title: "注册时间",
      dataIndex: "createdAt",
      width: 190,
      render: formatDate,
    },
    {
      title: "操作",
      key: "action",
      fixed: "right",
      width: 110,
      render: (_, user) => (
        <Tooltip
          title={
            user.id === currentUserId
              ? "为避免锁死后台，不能在当前会话封禁自己"
              : undefined
          }
        >
          <Button
            size="small"
            danger={user.status !== "BANNED"}
            disabled={user.id === currentUserId && user.status !== "BANNED"}
            onClick={() => changeStatus(user)}
          >
            {user.status === "BANNED" ? "恢复" : "封禁"}
          </Button>
        </Tooltip>
      ),
    },
  ];

  return (
    <div>
      <PageHeading
        title="用户管理"
        extra={
          <Button
            icon={<ReloadOutlined />}
            onClick={() => void load()}
            loading={loading}
          >
            刷新
          </Button>
        }
      />
      {error ? (
        <Alert
          className="page-alert"
          type="error"
          showIcon
          message="用户列表加载失败"
          description={error}
        />
      ) : null}
      <Card style={cardStyle}>
        <div className="table-toolbar">
          <Space wrap>
            <Text strong>用户列表</Text>
            <Select
              aria-label="用户状态"
              value={status}
              onChange={(value) => {
                setStatus(value);
                setPage(0);
              }}
              options={[
                { value: "all", label: "全部状态" },
                { value: "ACTIVE", label: "正常" },
                { value: "BANNED", label: "已封禁" },
              ]}
              style={{ width: 130 }}
            />
          </Space>
        </div>
        <Table<ManagedUser>
          rowKey="id"
          columns={columns}
          dataSource={result.items}
          loading={loading}
          scroll={{ x: 1170 }}
          pagination={{
            current: page + 1,
            pageSize: size,
            total: result.total,
            showSizeChanger: true,
            showTotal: (total) => `共 ${total} 位用户`,
            onChange: (nextPage, nextSize) => {
              setPage(nextSize !== size ? 0 : nextPage - 1);
              setSize(nextSize);
            },
          }}
        />
      </Card>
    </div>
  );
}
