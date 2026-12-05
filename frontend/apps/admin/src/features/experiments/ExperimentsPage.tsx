/**
 * @file ExperimentsPage.tsx
 * @brief 实验管理页：实验列表、流量比例与变体展示。
 * @description 只读呈现实验分桶配置；流量缺失按 100% 展示与后端兜底语义一致。
 */
import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Form,
  Input,
  InputNumber,
  Modal,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import { ReloadOutlined } from "@ant-design/icons";
import { adminApi, errorMessage, type ExperimentRecord } from "../../api";
import {
  cardStyle,
  displayValue,
  PageHeading,
  type Columns,
} from "../../shared/adminUi";

const { Text } = Typography;

interface ExperimentFormValues {
  name: string;
  layer: string;
  variants: string;
  traffic: number;
}

/** 展示实验列表并创建草稿实验。 */
export default function ExperimentsPage() {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<ExperimentFormValues>();
  const [items, setItems] = useState<ExperimentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setItems(await adminApi.listExperiments());
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    // 表单只创建 DRAFT；后端未提供启停/报告契约，因此页面不伪造后续动作。
    const values = await form.validateFields();
    setSubmitting(true);
    try {
      const id = await adminApi.createExperiment({
        ...values,
        status: "DRAFT",
      });
      message.success(`实验 ${id} 已创建`);
      setOpen(false);
      form.resetFields();
      await load();
    } catch (createError) {
      message.error(errorMessage(createError));
    } finally {
      setSubmitting(false);
    }
  };

  const columns: Columns<ExperimentRecord> = [
    {
      title: "实验 ID",
      dataIndex: "id",
      width: 180,
      render: (value: string) => <Text code>{value}</Text>,
    },
    { title: "名称", dataIndex: "name", width: 220, render: displayValue },
    { title: "互斥层", dataIndex: "layer", width: 150, render: displayValue },
    { title: "变体", dataIndex: "variants", render: displayValue },
    {
      title: "流量 (%)",
      dataIndex: "traffic",
      width: 110,
      render: displayValue,
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 110,
      render: (value: unknown) => <Tag>{displayValue(value)}</Tag>,
    },
    {
      // 回滚列直接读 Redis 里由 canary 脚本写入的审计字段：
      // 有 rollback_at 说明该实验的流量已被自动收回对照组，原因放在 tooltip 里。
      title: "回滚",
      dataIndex: "rollback_at",
      width: 150,
      render: (value: unknown, record) => {
        const rolledBackAt = typeof value === "string" ? value.trim() : "";
        if (!rolledBackAt) {
          return <Text type="secondary">—</Text>;
        }
        return (
          <Tooltip title={String(record.rollback_reason ?? "")}>
            <Tag color="red">已自动回滚</Tag>
          </Tooltip>
        );
      },
    },
  ];

  return (
    <div>
      <PageHeading
        title="A/B 实验"
        extra={
          <>
            <Button
              icon={<ReloadOutlined />}
              onClick={() => void load()}
              loading={loading}
            >
              刷新
            </Button>
            <Button type="primary" onClick={() => setOpen(true)}>
              新建实验
            </Button>
          </>
        }
      />
      {error ? (
        <Alert
          className="page-alert"
          type="error"
          showIcon
          message="实验列表加载失败"
          description={error}
        />
      ) : null}
      <Alert
        className="page-alert"
        type="info"
        showIcon
        message="按当前后端能力展示"
        description="后端只提供创建、列表与按用户查分桶三类接口，因此后台不伪造启动、停止或实验报告按钮；「已自动回滚」标记来自 canary 守卫写入实验配置的审计字段。"
      />
      <Card style={cardStyle}>
        <Table<ExperimentRecord>
          rowKey="id"
          columns={columns}
          dataSource={items}
          loading={loading}
          scroll={{ x: 900 }}
        />
      </Card>
      <Modal
        title="新建 A/B 实验"
        open={open}
        okText="创建"
        cancelText="取消"
        confirmLoading={submitting}
        onOk={() => void create()}
        onCancel={() => !submitting && setOpen(false)}
      >
        <Form<ExperimentFormValues>
          form={form}
          layout="vertical"
          initialValues={{ variants: "control,treatment", traffic: 10 }}
        >
          <Form.Item
            name="name"
            label="实验名称"
            rules={[{ required: true, message: "请输入实验名称" }]}
          >
            <Input />
          </Form.Item>
          <Form.Item
            name="layer"
            label="互斥层"
            rules={[{ required: true, message: "请输入互斥层" }]}
          >
            <Input placeholder="ranking" />
          </Form.Item>
          <Form.Item
            name="variants"
            label="变体（英文逗号分隔）"
            rules={[
              {
                required: true,
                pattern: /^[^,]+(,[^,]+)+$/,
                message: "至少填写两个逗号分隔的变体",
              },
            ]}
          >
            <Input />
          </Form.Item>
          <Form.Item
            name="traffic"
            label="流量百分比"
            rules={[{ required: true }]}
          >
            <InputNumber
              min={1}
              max={100}
              precision={0}
              style={{ width: "100%" }}
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
