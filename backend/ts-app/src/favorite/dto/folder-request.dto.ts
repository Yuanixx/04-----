/**
 * @file folder-request.dto.ts
 * @brief 收藏夹创建/更新请求 DTO：名称必填、描述与 isPublic 可选。
 * @description 名称长度约束镜像 Java 注解 message；isPublic 未传时服务层落库 false。创建与更新共用本 DTO，更新语义为部分字段覆盖。
 */
import { IsBoolean, IsOptional, Matches, MaxLength } from "class-validator";

/**
 * 创建收藏夹请求体。name 非空且不超过 50 字符（对齐 favorite_folder.name VARCHAR(50)）；
 * description/isPublic 可选。校验失败由全局 ValidationPipe 返回 400 + VALIDATION_FAILED。
 */
export class CreateFolderDto {
  /**
   * 收藏夹名：必填且不能是纯空白（\S 要求至少含一个非空白字符），
   * 最长 50 字符，对齐 favorite_folder.name VARCHAR(50) 的表结构约束。
   */
  @Matches(/\S/, { message: "name is required" })
  @MaxLength(50, { message: "name must be at most 50 characters" })
  name!: string;

  /** 描述：可选；未提供时跳过校验，服务层落库为 null。 */
  @IsOptional()
  description?: string | null;

  /** 是否公开：可选布尔；未提供时由服务层默认落库 false（收藏夹默认私有）。 */
  @IsOptional()
  @IsBoolean({ message: "isPublic must be a boolean" })
  isPublic?: boolean | null;
}

/** 更新收藏夹请求体；所有字段可选，只更新提供的字段。 */
export class UpdateFolderDto {
  /**
   * 新名称：可选；提供时同样要求非空白且 ≤50 字符。
   * 注意 name 只有"提供/不提供"两态：显式传 null 等同不更新
   * （业务上不允许把名称清空），与 description/isPublic 的三态语义不同。
   */
  @IsOptional()
  @Matches(/\S/, { message: "name is required" })
  @MaxLength(50, { message: "name must be at most 50 characters" })
  name?: string | null;

  /** 描述：undefined=不更新；null 或具体值=覆盖原值（支持显式清空描述）。 */
  @IsOptional()
  description?: string | null;

  /** 是否公开：undefined=不更新；null 或具体值=覆盖原值。 */
  @IsOptional()
  @IsBoolean({ message: "isPublic must be a boolean" })
  isPublic?: boolean | null;
}
