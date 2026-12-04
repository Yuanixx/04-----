/**
 * @file exposure-logger.service.ts
 * @brief 曝光落库：把每页展示的 (user, session, note, position, experiment, bucket) 写入 PostgreSQL。
 * @description 曝光是 A/B 离线分析的唯一事实源，采用"尽力而为"语义：任何写入失败只告警不抛错，
 * 绝不让埋点故障拖垮 Feed 主链路；匿名曝光不落库（没有稳定分桶身份）。
 */
import { Inject, Injectable } from "@nestjs/common";
import { SQL_EXECUTOR, type SqlExecutor } from "../../db/sql-executor";
import { toErrorMessage } from "../../common/utils/errors";
import { ExperimentAssignmentService } from "../experiment/experiment-assignment.service";

/** 单条 INSERT 语句的行数上限，控制绑定参数数量与单语句体积。 */
const ROWS_PER_STATEMENT = 100;

/** 曝光日志表的列顺序，与下面 VALUES 占位符顺序严格对应。 */
const INSERT_PREFIX =
  "INSERT INTO feed_exposure (user_id, session_id, note_id, position, experiment, bucket) VALUES ";

/**
 * 曝光写入器。为一次 Feed 页写一行/条笔记，实验与桶位取自
 * {@link ExperimentAssignmentService}，离线 `ml/scripts/ab_analysis.py` 可直接按
 * (experiment, bucket) 分组。
 */
@Injectable()
export class ExposureLoggerService {
  constructor(
    @Inject(SQL_EXECUTOR) private readonly executor: SqlExecutor,
    private readonly assignment: ExperimentAssignmentService,
  ) {}

  /**
   * 记录一页曝光，返回成功写入的行数。
   *
   * <p>position 使用页内下标（0 起），与离线 CTR 偏差分析需要的展示位置一致。
   * 无登录用户、空列表或数据库不可用时返回 0，调用方无需感知差异。
   */
  async logPage(
    userId: number | null,
    sessionId: string,
    noteIds: readonly number[],
  ): Promise<number> {
    if (userId == null || userId <= 0 || noteIds.length === 0) return 0;
    try {
      const resolution = await this.assignment.resolve("feed", userId);
      let written = 0;
      for (let start = 0; start < noteIds.length; start += ROWS_PER_STATEMENT) {
        const slice = noteIds.slice(start, start + ROWS_PER_STATEMENT);
        const placeholders: string[] = [];
        const params: unknown[] = [];
        for (let index = 0; index < slice.length; index++) {
          placeholders.push("(?, ?, ?, ?, ?, ?)");
          params.push(
            userId,
            sessionId,
            slice[index],
            start + index,
            resolution.experiment,
            resolution.bucket,
          );
        }
        const affected = await this.executor.update(
          INSERT_PREFIX + placeholders.join(", "),
          params,
        );
        written += affected;
      }
      return written;
    } catch (err) {
      // 曝光属于旁路事实，写入失败不影响本次 Feed；保留告警供对账发现漏埋。
      console.warn("[exposure] page log failed: " + toErrorMessage(err));
      return 0;
    }
  }
}
