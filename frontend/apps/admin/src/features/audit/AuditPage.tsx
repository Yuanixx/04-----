/**
 * @file AuditPage.tsx
 * @brief 审核管理页：待审任务列表与通过/驳回操作。
 * @description 职责：拉取待审队列并执行审核动作。并发抢占失败（409）时提示刷新重试；操作后局部刷新保持滚动位置。
 */
import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Col,
  Descriptions,
  Divider,
  Input,
  Modal,
  Progress,
  Radio,
  Row,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import {
  ApiError,
  adminApi,
  errorMessage,
  type AuditQueueStats,
  type AuditTask,
  type PageResult,
} from "../../api";
import {
  cardStyle,
  displayValue,
  formatDate,
  PageHeading,
  StatCard,
  statusColor,
  type Columns,
} from "../../shared/adminUi";

const { Text } = Typography;

/** 展示审核队列并提交通过或拒绝决策。 */
export default function AuditPage() {
  const { message } = AntApp.useApp();
  const [result, setResult] = useState<PageResult<AuditTask>>({
    items: [],
    total: 0,
    page: 0,
    size: 20,
  });
  const [stats, setStats] = useState<AuditQueueStats | null>(null);
  const [page, setPage] = useState(0);
  const [size, setSize] = useState(20);
  const [status, setStatus] = useState("PENDING");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [reviewingTask, setReviewingTask] = useState<AuditTask | null>(null);
  const [decision, setDecision] = useState<"approve" | "reject">("approve");
  const [comment, setComment] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [tasks, queueStats] = await Promise.all([
        adminApi.getAuditTasks(page, size, status),
        adminApi.getAuditStats(),
      ]);
      setResult(tasks);
      setStats(queueStats);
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

  const openReview = (task: AuditTask) => {
    setReviewingTask(task);
    setDecision("approve");
    setComment("");
  };

  const submitReview = async () => {
    // 审核是并发敏感写操作；409 表示任务已被他人处理，刷新队列而不是覆写本地行。
    if (!reviewingTask) return;
    setSubmitting(true);
    try {
      await adminApi.reviewAuditTask(
        reviewingTask.id,
        decision,
        comment.trim(),
      );
      message.success(
        `任务 ${reviewingTask.id} 已${decision === "approve" ? "通过" : "拒绝"}`,
      );
      setReviewingTask(null);
      setConflict(null);
      await load();
    } catch (reviewError) {
      if (reviewError instanceof ApiError && reviewError.status === 409) {
        const notice = `任务 ${reviewingTask.id} 已被其他管理员处理，队列已自动刷新。`;
        setConflict(notice);
        message.warning(notice);
        setReviewingTask(null);
        await load();
      } else {
        message.error(errorMessage(reviewError));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const columns: Columns<AuditTask> = [
    {
      title: "任务 ID",
      dataIndex: "id",
      width: 110,
      render: (value: number) => <Text code>{value}</Text>,
    },
    {
      title: "对象类型",
      dataIndex: "target_type",
      width: 100,
      render: (value: string) => <Tag>{value}</Tag>,
    },
    { title: "对象 ID", dataIndex: "target_id", width: 110 },
    {
      title: "风险分",
      dataIndex: "risk_score",
      width: 150,
      render: (score: number | null) =>
        score === null ? (
          "—"
        ) : (
          <Progress
            percent={Math.round(score * 100)}
            size="small"
            status={score >= 0.8 ? "exception" : "normal"}
          />
        ),
    },
    {
      title: "队列级别",
      dataIndex: "queue_level",
      width: 110,
      render: displayValue,
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 110,
      render: (value: string) => <Tag color={statusColor(value)}>{value}</Tag>,
    },
    {
      title: "创建时间",
      dataIndex: "created_at",
      width: 190,
      render: formatDate,
    },
    {
      title: "操作",
      key: "action",
      fixed: "right",
      width: 100,
      render: (_, task) =>
        task.status === "PENDING" ? (
          <Button type="primary" size="small" onClick={() => openReview(task)}>
            审核
          </Button>
        ) : (
          <Text type="secondary">已处理</Text>
        ),
    },
  ];

  return (
    <div>
      <PageHeading
        title="审核管理"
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
      {conflict ? (
        <Alert
          className="page-alert"
          type="warning"
          showIcon
          closable
          onClose={() => setConflict(null)}
          message="并发审核冲突"
          description={conflict}
        />
      ) : null}
      {error ? (
        <Alert
          className="page-alert"
          type="error"
          showIcon
          message="审核队列加载失败"
          description={error}
        />
      ) : null}
      <Row gutter={[16, 16]} className="summary-row">
        <Col xs={24} md={8}>
          <StatCard
            title="待审核"
            value={stats?.pending ?? 0}
            icon={<ClockCircleOutlined />}
            color="#d97706"
          />
        </Col>
        <Col xs={24} md={8}>
          <StatCard
            title="今日已审核"
            value={stats?.reviewedToday ?? 0}
            icon={<CheckCircleOutlined />}
            color="#059669"
          />
        </Col>
        <Col xs={24} md={8}>
          <StatCard
            title="一级实时队列"
            value={stats?.realtimePending ?? 0}
            icon={<ThunderboltOutlined />}
            color="#4f46e5"
          />
        </Col>
      </Row>
      <Card style={cardStyle}>
        <div className="table-toolbar">
          <Space wrap>
            <Text strong>审核任务</Text>
            <Select
              aria-label="审核状态"
              value={status}
              onChange={(value) => {
                setStatus(value);
                setPage(0);
              }}
              options={[
                { value: "all", label: "全部状态" },
                { value: "PENDING", label: "待审核" },
                { value: "APPROVED", label: "已通过" },
                { value: "REJECTED", label: "已拒绝" },
              ]}
              style={{ width: 130 }}
            />
          </Space>
        </div>
        <Table<AuditTask>
          rowKey="id"
          columns={columns}
          dataSource={result.items}
          loading={loading}
          scroll={{ x: 980 }}
          pagination={{
            current: page + 1,
            pageSize: size,
            total: result.total,
            showSizeChanger: true,
            showTotal: (total) => `共 ${total} 条`,
            onChange: (nextPage, nextSize) => {
              setPage(nextSize !== size ? 0 : nextPage - 1);
              setSize(nextSize);
            },
          }}
        />
      </Card>

      <Modal
        title={reviewingTask ? `审核任务 ${reviewingTask.id}` : "审核任务"}
        open={reviewingTask !== null}
        okText="提交审核"
        cancelText="取消"
        confirmLoading={submitting}
        onOk={() => void submitReview()}
        onCancel={() => !submitting && setReviewingTask(null)}
      >
        {reviewingTask ? (
          <>
            <Descriptions size="small" column={1} bordered>
              <Descriptions.Item label="审核对象">
                {reviewingTask.target_type} #{reviewingTask.target_id}
              </Descriptions.Item>
              <Descriptions.Item label="风险评分">
                {reviewingTask.risk_score ?? "—"}
              </Descriptions.Item>
              <Descriptions.Item label="队列级别">
                {reviewingTask.queue_level ?? "—"}
              </Descriptions.Item>
            </Descriptions>
            <Divider />
            <Space direction="vertical" size="middle" style={{ width: "100%" }}>
              <Radio.Group
                value={decision}
                onChange={(event) =>
                  setDecision(event.target.value as "approve" | "reject")
                }
              >
                <Radio.Button value="approve">通过</Radio.Button>
                <Radio.Button value="reject">拒绝</Radio.Button>
              </Radio.Group>
              <Input.TextArea
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                rows={4}
                maxLength={500}
                showCount
                placeholder="审核备注（可选）"
              />
            </Space>
          </>
        ) : null}
      </Modal>
    </div>
  );
}
