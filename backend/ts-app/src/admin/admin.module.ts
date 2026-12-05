/**
 * @file admin.module.ts
 * @brief admin 模块装配：注册控制器与各子服务 provider 并导出门面。
 * @description NestJS 模块定义，导入 InfraModule 获得 DB/Redis/Kafka 注入令牌；providers 列出全部门面与子服务，exports 仅暴露 AdminService 与必要协作服务，保持模块间最小耦合面。
 */
import { Module } from "@nestjs/common";
import { AdminController } from "./controller/admin.controller";
import { AdminAuditService } from "./service/admin-audit.service";
import { AdminConfigService } from "./service/admin-config.service";
import { AdminDashboardService } from "./service/admin-dashboard.service";
import { AdminExperimentService } from "./service/admin-experiment.service";
import { AdminNoteService } from "./service/admin-note.service";
import { AdminOutboxService } from "./service/admin-outbox.service";
import { AdminService } from "./service/admin.service";
import { AdminUserMutationService } from "./service/admin-user-mutation.service";
import { AdminUserPersonaService } from "./service/admin-user-persona.service";
import { AdminUserQueryService } from "./service/admin-user-query.service";

/**
 * 管理后台模块（对应 Java admin-module）。
 * 依赖 SQL_EXECUTOR / REDIS / KafkaPublisher，由全局装配层提供。
 *
 * 装配思路：对外只导出 AdminService facade，Controller（含模块外调用方）
 * 一律经由 facade 转发，不直接感知各 owning service——
 * 这样事务边界与数据访问细节收敛在各自 service 内，替换实现不影响调用方。
 */
@Module({
  // 管理端唯一控制器：/api/v1/admin/** 路由 + @Roles('ADMIN') 权限控制。
  controllers: [AdminController],
  providers: [
    // facade：所有转发方法的稳定入口。
    AdminService,
    // 配置中心：Redis 在线配置 + PG 历史快照。
    AdminConfigService,
    // 仪表盘聚合指标。
    AdminDashboardService,
    // 实验创建/列表/手动分流。
    AdminExperimentService,
    // 审核队列与审核决策（含审计留痕）。
    AdminAuditService,
    // 用户只读查询：列表/详情/行映射。
    AdminUserQueryService,
    // 用户 mutation：资料/角色更新、封禁解封 + token 撤销。
    AdminUserMutationService,
    // 用户画像只读聚合：PG 行为统计 + Redis 兴趣标签降级读取。
    AdminUserPersonaService,
    // 笔记管理：分页查询、状态变更与 note_status_changed 事件。
    AdminNoteService,
    // outbox 运维面：积压统计与失败重投（relay 停放后的恢复入口）。
    AdminOutboxService,
  ],
  // 仅导出 facade：模块外只见 AdminService，内部 service 保持封装。
  exports: [AdminService],
})
export class AdminModule {}
