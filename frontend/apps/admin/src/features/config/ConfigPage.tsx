/**
 * @file ConfigPage.tsx
 * @brief 推荐配置页：运行时参数编辑、版本历史与回滚。
 * @description 按 section 编辑 JSON 参数并提交新版本；展示版本单调递增的历史列表，回滚创建新版本而非覆盖历史。保存前本地 JSON 校验防脏配置。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  Divider,
  Drawer,
  Empty,
  Input,
  InputNumber,
  Space,
  Spin,
  Table,
  Tag,
  Typography,
} from "antd";
import {
  HistoryOutlined,
  ReloadOutlined,
  RollbackOutlined,
  SaveOutlined,
} from "@ant-design/icons";
import {
  adminApi,
  errorMessage,
  isMissingEndpoint,
  type ConfigHistoryEntry,
  type JsonObject,
  type PageResult,
} from "../../api";
import {
  cardStyle,
  displayValue,
  formatDate,
  PageHeading,
  type Columns,
} from "../../shared/adminUi";

const { Text } = Typography;

type ParsedConfig = { value: JsonObject | null; error: string | null };

/** 解析 JSON 配置文本并校验其顶层对象形状。 */
function parseConfig(text: string): ParsedConfig {
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return { value: null, error: "顶层配置必须是 JSON 对象" };
    }
    if (Object.keys(parsed).length === 0) {
      return { value: null, error: "后端拒绝空配置，请至少保留一个顶层配置段" };
    }
    return { value: parsed as JsonObject, error: null };
  } catch (error) {
    return {
      value: null,
      error: error instanceof Error ? error.message : "JSON 格式错误",
    };
  }
}

/** 查看、编辑、发布及回滚推荐系统配置。 */
export default function ConfigPage() {
  const { message, modal } = AntApp.useApp();
  const [editor, setEditor] = useState("{}");
  const [savedEditor, setSavedEditor] = useState("{}");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [historyResult, setHistoryResult] = useState<
    PageResult<ConfigHistoryEntry>
  >({
    items: [],
    total: 0,
    page: 0,
    size: 20,
  });
  const [historyState, setHistoryState] = useState<
    "loading" | "available" | "unavailable" | "error"
  >("loading");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [rollbackVersion, setRollbackVersion] = useState<number | null>(null);

  const parsed = useMemo(() => parseConfig(editor), [editor]);
  const dirty = editor !== savedEditor;

  const loadOptionalMetadata = useCallback(async () => {
    // 历史和版本是可选能力，分别用 allSettled 处理：缺少查询 endpoint 不应阻断主配置。
    const [historySettlement, versionResult] = await Promise.allSettled([
      adminApi.getConfigHistory(0, 20),
      adminApi.getConfigVersion(),
    ]);

    if (historySettlement.status === "fulfilled") {
      const sorted = [...historySettlement.value.items].sort(
        (left, right) => right.version - left.version,
      );
      setHistoryResult({ ...historySettlement.value, items: sorted });
      setHistoryState("available");
      if (sorted[0]) setRollbackVersion(sorted[0].version);
    } else if (isMissingEndpoint(historySettlement.reason)) {
      setHistoryResult({ items: [], total: 0, page: 0, size: 20 });
      setHistoryState("unavailable");
    } else {
      setHistoryState("error");
    }

    if (versionResult.status === "fulfilled") {
      setVersion(versionResult.value);
    } else if (
      historySettlement.status === "fulfilled" &&
      historySettlement.value.items[0]
    ) {
      setVersion(historySettlement.value.items[0].version);
    } else {
      setVersion(null);
    }
  }, []);

  const loadHistoryPage = useCallback(async (page: number, size: number) => {
    setHistoryState("loading");
    try {
      const next = await adminApi.getConfigHistory(page, size);
      setHistoryResult(next);
      setHistoryState("available");
    } catch (error) {
      setHistoryState(isMissingEndpoint(error) ? "unavailable" : "error");
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const config = await adminApi.getConfig();
      const formatted = JSON.stringify(config, null, 2);
      setEditor(formatted);
      setSavedEditor(formatted);
      setLoadError(null);
      await loadOptionalMetadata();
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [loadOptionalMetadata]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    // 先以本地 parse 结果挡住无效 JSON，再执行全量 PUT，成功后重新读取服务端快照。
    if (!parsed.value) {
      message.error(parsed.error || "配置格式错误");
      return;
    }
    setSaving(true);
    try {
      await adminApi.updateConfig(parsed.value);
      message.success("配置已覆盖更新，在线推荐会在本地缓存刷新后读取新值");
      await load();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const rollback = (targetVersion: number | null) => {
    if (
      !targetVersion ||
      !Number.isInteger(targetVersion) ||
      targetVersion <= 0
    ) {
      message.error("请输入有效的正整数版本号");
      return;
    }
    modal.confirm({
      title: `回滚到历史版本 v${targetVersion}`,
      content: "回滚会恢复该快照，并由服务端创建一个新的单调递增版本。",
      okText: "确认回滚",
      cancelText: "取消",
      onOk: async () => {
        try {
          await adminApi.rollbackConfig(targetVersion);
          message.success(`已按 v${targetVersion} 恢复配置`);
          setHistoryOpen(false);
          await load();
        } catch (error) {
          message.error(errorMessage(error));
          throw error;
        }
      },
    });
  };

  const historyColumns: Columns<ConfigHistoryEntry> = [
    {
      title: "版本",
      dataIndex: "version",
      width: 90,
      render: (value: number) => <Text code>v{value}</Text>,
    },
    {
      title: "操作人",
      dataIndex: "operator",
      width: 110,
      render: displayValue,
    },
    {
      title: "备注",
      dataIndex: "comment",
      ellipsis: true,
      render: displayValue,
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
      width: 90,
      render: (_, record) => (
        <Button size="small" onClick={() => rollback(record.version)}>
          回滚
        </Button>
      ),
    },
  ];

  return (
    <div>
      <PageHeading
        title="推荐配置"
        extra={
          <>
            <Tag color="blue">
              {version ? `当前版本 v${version}` : "版本由服务端管理"}
            </Tag>
            <Button
              icon={<HistoryOutlined />}
              onClick={() => setHistoryOpen(true)}
            >
              历史 / 回滚
            </Button>
            <Button
              icon={<ReloadOutlined />}
              onClick={() => void load()}
              loading={loading}
            >
              重新读取
            </Button>
          </>
        }
      />
      {loadError ? (
        <Alert
          className="page-alert"
          type="error"
          showIcon
          message="配置读取失败"
          description={loadError}
        />
      ) : null}
      <Card style={cardStyle}>
        <Alert
          className="page-alert"
          type="info"
          showIcon
          message="全量 JSON 配置"
          description="PUT 接口采用覆盖式更新。编辑器保留服务端所有未知配置段，避免表单只保存可见字段而误删其他策略。"
        />
        <Spin spinning={loading}>
          <Input.TextArea
            aria-label="推荐配置 JSON"
            className="json-editor"
            value={editor}
            onChange={(event) => setEditor(event.target.value)}
            autoSize={{ minRows: 20, maxRows: 36 }}
            spellCheck={false}
          />
          {parsed.error ? (
            <Alert
              className="editor-error"
              type="error"
              showIcon
              message={parsed.error}
            />
          ) : null}
          <div className="form-actions">
            {dirty ? (
              <Tag color="orange">有未保存变更</Tag>
            ) : (
              <Tag color="green">与服务端一致</Tag>
            )}
            <Button disabled={!dirty} onClick={() => setEditor(savedEditor)}>
              放弃修改
            </Button>
            <Button
              type="primary"
              icon={<SaveOutlined />}
              disabled={!dirty || Boolean(parsed.error)}
              loading={saving}
              onClick={() => void save()}
            >
              保存全量配置
            </Button>
          </div>
        </Spin>
      </Card>

      <Drawer
        title="配置历史与回滚"
        width={720}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
      >
        {historyState === "loading" ? <Spin /> : null}
        {historyState === "unavailable" ? (
          <Alert
            className="page-alert"
            type="warning"
            showIcon
            message="当前 Java 服务未暴露历史查询接口"
            description="该部署仍可按已知版本号调用真实回滚接口；请升级到包含配置历史查询契约的 Java 版本。"
          />
        ) : null}
        {historyState === "error" ? (
          <Alert
            className="page-alert"
            type="error"
            showIcon
            message="历史记录读取失败"
          />
        ) : null}
        {historyState === "available" ? (
          historyResult.items.length > 0 ? (
            <Table
              rowKey={(record) => record.id ?? record.version}
              columns={historyColumns}
              dataSource={historyResult.items}
              size="small"
              pagination={{
                current: historyResult.page + 1,
                pageSize: historyResult.size,
                total: historyResult.total,
                showSizeChanger: true,
                pageSizeOptions: [10, 20, 50, 100],
                showTotal: (total) => `共 ${total} 个历史版本`,
                onChange: (nextPage, nextSize) => {
                  const apiPage =
                    nextSize !== historyResult.size ? 0 : nextPage - 1;
                  void loadHistoryPage(apiPage, nextSize);
                },
              }}
            />
          ) : (
            <Empty description="暂无历史快照" />
          )
        ) : null}
        <Divider>按版本号回滚</Divider>
        <Space.Compact block>
          <InputNumber
            min={1}
            precision={0}
            value={rollbackVersion}
            onChange={(value) => setRollbackVersion(value)}
            placeholder="历史版本号"
            style={{ width: "100%" }}
          />
          <Button
            icon={<RollbackOutlined />}
            onClick={() => rollback(rollbackVersion)}
          >
            回滚
          </Button>
        </Space.Compact>
      </Drawer>
    </div>
  );
}
