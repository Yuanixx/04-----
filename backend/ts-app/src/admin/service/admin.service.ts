/**
 * @file admin.service.ts
 * @brief 管理模块聚合门面：组合八个子服务并对控制器暴露统一入口。
 * @description 纯转发层：不持有状态、不写 SQL、不承担事务——事务一律留在执行 SQL 的 owning service（audit/note/mutation/config 等）。存在意义是让控制器依赖单一稳定接口，子服务重构不影响路由层。
 */
import { Injectable } from "@nestjs/common";
import type { AdminUserDetailResponse } from "../dto/admin-user-detail.response";
import type { AdminUserPageResponse } from "../dto/admin-user-page.response";
import type { AdminUserUpdateRequest } from "../dto/admin-user-update.request";
import type { UserPersonaResponse } from "../dto/user-persona.response";
import { AdminAuditService } from "./admin-audit.service";
import { AdminConfigService } from "./admin-config.service";
import { AdminDashboardService } from "./admin-dashboard.service";
import { AdminExperimentService } from "./admin-experiment.service";
import { AdminNoteService } from "./admin-note.service";
import { AdminOutboxService, OutboxStats } from "./admin-outbox.service";
import { AdminUserMutationService } from "./admin-user-mutation.service";
import { AdminUserPersonaService } from "./admin-user-persona.service";
import { AdminUserQueryService } from "./admin-user-query.service";

/**
 * 管理后台的稳定调用入口（对应 Java AdminService facade）。
 * Controller 只依赖本 facade；配置、运营、审核、用户和笔记的数据访问与事务边界由各自的
 * owning service 承担，facade 只做转发，不开启自己的事务。
 */
@Injectable()
export class AdminService {
  constructor(
    private readonly configService: AdminConfigService,
    private readonly dashboardService: AdminDashboardService,
    private readonly experimentService: AdminExperimentService,
    private readonly auditService: AdminAuditService,
    private readonly userQueryService: AdminUserQueryService,
    private readonly userPersonaService: AdminUserPersonaService,
    private readonly userMutationService: AdminUserMutationService,
    private readonly noteService: AdminNoteService,
    private readonly outboxService: AdminOutboxService,
  ) {}

  /** 转发：读取 Redis 中的当前生效配置（全部 section）。 */
  getConfig(): Promise<Record<string, unknown>> {
    return this.configService.getConfig();
  }

  /** 转发：按 key 读单个配置项，缺失时回退调用方默认值。 */
  getConfigValue(key: string, defaultValue: string): Promise<string> {
    return this.configService.getConfigValue(key, defaultValue);
  }

  /** 转发：取单调不减的配置版本号（Redis 计数器与 PG 历史取 max）。 */
  getCurrentConfigVersion(): Promise<number> {
    return this.configService.getCurrentConfigVersion();
  }

  /** 转发：分页读取配置历史快照，最新版本在前。 */
  getConfigHistory(
    page: number,
    size: number,
  ): Promise<Record<string, unknown>> {
    return this.configService.getConfigHistory(page, size);
  }

  /** 转发：覆盖在线配置并追加历史记录（版本号由 config service 原子分配）。 */
  updateConfig(config: Record<string, unknown>): Promise<void> {
    return this.configService.updateConfig(config);
  }

  /** 转发：把指定历史版本的快照作为新版本重新上线（append-only 回滚）。 */
  rollbackConfig(version: number): Promise<void> {
    return this.configService.rollbackConfig(version);
  }

  /** 转发：仪表盘聚合指标（用户/笔记/审核等总量与趋势）。 */
  getDashboard(): Promise<Record<string, unknown>> {
    return this.dashboardService.getDashboard();
  }

  /** 转发：读取待处理的内容审核队列。 */
  getAuditQueue(): Promise<Record<string, unknown>> {
    return this.auditService.getAuditQueue();
  }

  /** 转发：创建新实验（实验名唯一性由 experiment service 校验）。 */
  createExperiment(config: Record<string, unknown>): Promise<string> {
    return this.experimentService.createExperiment(config);
  }

  /** 转发：列出全部实验及其分流配置。 */
  listExperiments(): Promise<Record<string, string>[]> {
    return this.experimentService.listExperiments();
  }

  /** 转发：把指定用户手动分配进某实验组（运营白名单场景）。 */
  assignExperiment(experimentName: string, userId: number): Promise<string> {
    return this.experimentService.assignExperiment(experimentName, userId);
  }

  /** 转发：读取搜索事件 outbox 的积压统计与最近失败事件。 */
  getOutboxStats(): Promise<OutboxStats> {
    return this.outboxService.getStats();
  }

  /** 转发：重投单条失败事件，返回实际重置行数（0 表示不存在或不是 FAILED）。 */
  retryOutboxEvent(id: number): Promise<number> {
    return this.outboxService.retry(id);
  }

  /** 转发：批量重投最早的失败事件，返回重置行数。 */
  retryFailedOutboxEvents(limit?: number): Promise<number> {
    return this.outboxService.retryFailed(limit);
  }

  /** 转发：清理超过保留期的已投递事件，返回删除行数。 */
  purgePublishedOutboxEvents(olderThanDays?: number): Promise<number> {
    return this.outboxService.purgePublished(olderThanDays);
  }

  /** 转发：分页读取审核任务，可按状态过滤（与笔记列表同款 "all" 哨兵约定）。 */
  getAuditTasks(
    page: number,
    size: number,
    status: string | null | undefined,
  ): Promise<Record<string, unknown>> {
    return this.auditService.getAuditTasks(page, size, status);
  }

  /** 转发：审核员对任务作出通过/驳回决策；reviewerId 用于审计留痕。 */
  reviewAuditTask(
    taskId: number,
    reviewerId: number,
    decision: string | null | undefined,
    comment: string | null | undefined,
  ): Promise<void> {
    return this.auditService.reviewAuditTask(
      taskId,
      reviewerId,
      decision,
      comment,
    );
  }

  /** 转发：分页读取用户列表，支持关键词/状态/角色筛选（防 N+1 聚合计数）。 */
  getUsers(
    page: number,
    size: number,
    status: string | null | undefined,
    role: string | null | undefined,
    keyword: string | null | undefined,
  ): Promise<AdminUserPageResponse> {
    return this.userQueryService.getUsers(page, size, status, role, keyword);
  }

  /** 转发：读取单个用户的管理员详情（含聚合计数，不含凭据字段）。 */
  getUser(userId: number): Promise<AdminUserDetailResponse> {
    return this.userQueryService.getUser(userId);
  }

  /** 转发：读取用户行为画像（窗口 7..90 天，PG 聚合 + Redis 兴趣标签）。 */
  getUserPersona(userId: number, days: number): Promise<UserPersonaResponse> {
    return this.userPersonaService.getUserPersona(userId, days);
  }

  /** 转发：部分更新用户资料/角色；operatorId 用于"不能自降 ADMIN"校验。 */
  updateUser(
    operatorId: number,
    userId: number,
    request: AdminUserUpdateRequest,
  ): Promise<AdminUserDetailResponse> {
    return this.userMutationService.updateUser(operatorId, userId, request);
  }

  /** 转发：封禁/解封用户；封禁成功后联动撤销全部 refresh token。 */
  updateUserStatus(
    operatorId: number,
    userId: number,
    status: string | null | undefined,
  ): Promise<void> {
    return this.userMutationService.updateUserStatus(
      operatorId,
      userId,
      status,
    );
  }

  /** 转发：分页读取笔记列表（带作者昵称，可按状态过滤）。 */
  getNotes(
    page: number,
    size: number,
    status: string | null | undefined,
  ): Promise<Record<string, unknown>> {
    return this.noteService.getNotes(page, size, status);
  }

  /** 转发：变更笔记状态（事务内更新，提交后发 note_status_changed 事件）。 */
  updateNoteStatus(
    noteId: number,
    status: string | null | undefined,
  ): Promise<void> {
    return this.noteService.updateNoteStatus(noteId, status);
  }
}
