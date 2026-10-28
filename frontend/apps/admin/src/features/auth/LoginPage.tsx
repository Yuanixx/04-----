/**
 * @file LoginPage.tsx
 * @brief 管理台登录页：管理员凭证表单。
 * @description 登录成功存储令牌并跳转仪表盘；401 提示凭证错误，不区分账号不存在与密码错误（防枚举）。
 */
import { useState } from "react";
import {
  App as AntApp,
  Avatar,
  Button,
  Card,
  Form,
  Input,
  Typography,
} from "antd";
import { SafetyOutlined } from "@ant-design/icons";
import { API_BASE, adminApi, errorMessage, saveSession } from "../../api";

const { Text, Title } = Typography;

interface LoginValues {
  email: string;
  password: string;
}

/** 未登录时展示的管理员登录页面。 */
export default function LoginPage({
  onAuthenticated,
}: {
  onAuthenticated: () => void;
}) {
  const { message } = AntApp.useApp();
  const [submitting, setSubmitting] = useState(false);

  const submit = async (values: LoginValues) => {
    // 登录成功后才保存 token；失败只显示错误，不改变外层 authenticated 状态。
    setSubmitting(true);
    try {
      const auth = await adminApi.login(values.email, values.password);
      saveSession(auth);
      message.success(`欢迎，${auth.profile.nickname}`);
      onAuthenticated();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-shell">
      <Card className="login-card" bordered={false}>
        <div className="login-brand">
          <Avatar
            size={52}
            icon={<SafetyOutlined />}
            className="login-avatar"
          />
          <Title level={3}>Moment 运营后台</Title>
          <Text type="secondary">使用 ADMIN 账号登录，身份只从 JWT 获取</Text>
        </div>
        <Form<LoginValues>
          layout="vertical"
          onFinish={submit}
          requiredMark={false}
        >
          <Form.Item
            name="email"
            label="邮箱"
            rules={[
              { required: true, type: "email", message: "请输入有效邮箱" },
            ]}
          >
            <Input
              autoComplete="username"
              size="large"
              placeholder="admin@example.com"
            />
          </Form.Item>
          <Form.Item
            name="password"
            label="密码"
            rules={[{ required: true, message: "请输入密码" }]}
          >
            <Input.Password autoComplete="current-password" size="large" />
          </Form.Item>
          <Button
            type="primary"
            htmlType="submit"
            loading={submitting}
            block
            size="large"
          >
            登录运营后台
          </Button>
        </Form>
        <Text type="secondary" className="api-base-hint">
          API：{API_BASE}
        </Text>
      </Card>
    </div>
  );
}
