/**
 * @file DashboardPage.tsx
 * @brief 仪表盘页：核心指标卡片与趋势图。
 * @description 聚合展示用户/笔记/互动指标；数据为空或加载失败分别渲染空态与错误态。
 */
import { useCallback, useEffect, useState } from "react";
import { Alert, Button, Col, Divider, Row, Spin, Tag } from "antd";
import {
  BarChartOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  EyeOutlined,
  ReloadOutlined,
  SafetyOutlined,
  TeamOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from "@ant-design/icons";
import {
  adminApi,
  errorMessage,
  type AuditQueueStats,
  type DashboardMetrics,
  type OutboxStats,
} from "../../api";
import { formatDate, PageHeading, StatCard } from "../../shared/adminUi";

/** 汇总 DAU、曝光、点击等核心运营指标。 */
export default function DashboardPage() {
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [auditStats, setAuditStats] = useState<AuditQueueStats | null>(null);
  const [outbox, setOutbox] = useState<OutboxStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    // 看板三个接口并行读取，任一失败保留已有数据并显示错误；30 秒轮询由 effect 清理。
    setLoading(true);
    try {
      const [dashboard, audit, outboxStats] = await Promise.all([
        adminApi.getDashboard(),
        adminApi.getAuditStats(),
        adminApi.getOutboxStats(),
      ]);
      setMetrics(dashboard);
      setAuditStats(audit);
      setOutbox(outboxStats);
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  return (
    <div>
      <PageHeading
        title="数据看板"
        extra={
          <>
            {metrics ? (
              <Tag color="processing">
                更新于 {formatDate(metrics.timestamp)}
              </Tag>
            ) : null}
            <Button
              icon={<ReloadOutlined />}
              onClick={() => void load()}
              loading={loading}
            >
              刷新
            </Button>
          </>
        }
      />
      {error ? (
        <Alert
          className="page-alert"
          type="error"
          showIcon
          message="看板加载失败"
          description={error}
        />
      ) : null}
      <Spin spinning={loading && metrics === null}>
        <Row gutter={[16, 16]}>
          <Col xs={24} sm={12} xl={8}>
            <StatCard
              title="日活跃用户 (DAU)"
              value={metrics?.dau ?? 0}
              icon={<UserOutlined />}
              color="#4f46e5"
            />
          </Col>
          <Col xs={24} sm={12} xl={8}>
            <StatCard
              title="月活跃用户 (MAU)"
              value={metrics?.mau ?? 0}
              icon={<TeamOutlined />}
              color="#0891b2"
            />
          </Col>
          <Col xs={24} sm={12} xl={8}>
            <StatCard
              title="今日曝光"
              value={metrics?.exposure ?? 0}
              icon={<EyeOutlined />}
              color="#d97706"
            />
          </Col>
          <Col xs={24} sm={12} xl={8}>
            <StatCard
              title="今日 CTR"
              value={metrics?.ctr ?? 0}
              suffix="%"
              precision={2}
              icon={<BarChartOutlined />}
              color="#059669"
            />
          </Col>
          <Col xs={24} sm={12} xl={8}>
            <StatCard
              title="今日新增用户"
              value={metrics?.newUsers ?? 0}
              icon={<UserOutlined />}
              color="#0d9488"
            />
          </Col>
          <Col xs={24} sm={12} xl={8}>
            <StatCard
              title="今日新增笔记"
              value={metrics?.newNotes ?? 0}
              icon={<ThunderboltOutlined />}
              color="#7c3aed"
            />
          </Col>
        </Row>
        <Divider orientation="left">推荐埋点（近 24 小时）</Divider>
        <Row gutter={[16, 16]}>
          <Col xs={24} sm={12} xl={6}>
            <StatCard
              title="曝光（事实表）"
              value={metrics?.exposure24h ?? 0}
              icon={<EyeOutlined />}
              color="#2563eb"
            />
          </Col>
          <Col xs={24} sm={12} xl={6}>
            <StatCard
              title="点击"
              value={metrics?.click24h ?? 0}
              icon={<BarChartOutlined />}
              color="#059669"
            />
          </Col>
          <Col xs={24} sm={12} xl={6}>
            <StatCard
              title="点击率"
              value={Number(((metrics?.ctr24h ?? 0) * 100).toFixed(2))}
              suffix="%"
              precision={2}
              icon={<ThunderboltOutlined />}
              color="#d97706"
            />
          </Col>
          <Col xs={24} sm={12} xl={6}>
            <StatCard
              title="曝光用户数"
              value={metrics?.exposedUsers24h ?? 0}
              icon={<TeamOutlined />}
              color="#0891b2"
            />
          </Col>
        </Row>
        <div className="dashboard-experiments">
          {(metrics?.experiments ?? []).length === 0 ? (
            <Alert
              type="info"
              showIcon
              message="近 24 小时没有带实验桶的曝光"
              description="未命中实验的曝光只写入空实验名，命中后这里会按实验与变体列出曝光量。"
            />
          ) : (
            (metrics?.experiments ?? []).map((item) => (
              <Tag key={item.experiment + ":" + item.bucket} color="blue">
                {item.experiment} / {item.bucket}：{item.exposures}
              </Tag>
            ))
          )}
        </div>
        <Divider orientation="left">审核实时状态</Divider>
        <Row gutter={[16, 16]}>
          <Col xs={24} md={6}>
            <StatCard
              title="待审核"
              value={auditStats?.pending ?? 0}
              icon={<ClockCircleOutlined />}
              color="#d97706"
            />
          </Col>
          <Col xs={24} md={6}>
            <StatCard
              title="今日已审核"
              value={auditStats?.reviewedToday ?? 0}
              icon={<CheckCircleOutlined />}
              color="#059669"
            />
          </Col>
          <Col xs={24} md={6}>
            <StatCard
              title="一级实时队列"
              value={auditStats?.realtimePending ?? 0}
              icon={<SafetyOutlined />}
              color="#4f46e5"
            />
          </Col>
          <Col xs={24} md={6}>
            <StatCard
              title="AI 高风险待审"
              value={metrics?.highRiskPending ?? 0}
              icon={<SafetyOutlined />}
              color="#dc2626"
            />
          </Col>
        </Row>
        <Divider orientation="left">搜索事件 outbox</Divider>
        <Row gutter={[16, 16]}>
          <Col xs={24} md={8}>
            <StatCard
              title="待投递"
              value={outbox?.pending ?? 0}
              icon={<ClockCircleOutlined />}
              color="#d97706"
            />
          </Col>
          <Col xs={24} md={8}>
            <StatCard
              title="已投递"
              value={outbox?.published ?? 0}
              icon={<CheckCircleOutlined />}
              color="#059669"
            />
          </Col>
          <Col xs={24} md={8}>
            <StatCard
              title="失败待重投"
              value={outbox?.failed ?? 0}
              icon={<SafetyOutlined />}
              color="#dc2626"
            />
          </Col>
        </Row>
        {(outbox?.failed ?? 0) > 0 ? (
          // 失败事件是人工处理队列：relay 已停止自动重试，必须由人确认根因后重投。
          <Alert
            className="page-alert"
            type="warning"
            showIcon
            message={`有 ${outbox?.failed ?? 0} 条索引事件投递失败，已停止自动重试`}
            description="先确认 Kafka/Elasticsearch 已恢复，再重投；重投会清零尝试次数并重新排队。"
            action={
              <Button
                size="small"
                loading={retrying}
                onClick={() => {
                  setRetrying(true);
                  adminApi
                    .retryFailedOutbox()
                    // 重投后立刻刷新统计，让运营看到 pending 回升、failed 归零。
                    .then(() => void load())
                    .catch((retryError) => setError(errorMessage(retryError)))
                    .finally(() => setRetrying(false));
                }}
              >
                重新投递
              </Button>
            }
          />
        ) : null}
      </Spin>
    </div>
  );
}
