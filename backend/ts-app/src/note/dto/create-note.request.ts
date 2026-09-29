/**
 * @file create-note.request.ts
 * @brief 发布笔记请求 DTO：标题/内容/图片/标签/类目/坐标校验。
 * @description 校验规则镜像 Java Bean Validation 注解 message；图片数组经 @ArrayElements 逐项校验宽高与 URL。坐标可为空，标签数量上限防止标签表膨胀。
 */
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsOptional,
  IsPositive,
  Matches,
  MaxLength,
  ValidateNested,
} from "class-validator";
import { ArrayElements } from "./array-elements.decorator";

/**
 * 图片请求 DTO（对应 Java NoteController.ImageRequest record）。
 * url 非空 ≤500 字符且必须 http/https；宽高为正整数。
 */
export class ImageRequest {
  @Matches(/\S/, { message: "image url is required" })
  @MaxLength(500, { message: "image url must be at most 500 characters" })
  @Matches(/^https?:\/\/.+$/, {
    message: "image url must start with http:// or https://",
  })
  url!: string;

  @IsOptional()
  @Type(() => Number)
  @IsPositive({ message: "image width must be positive" })
  width?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsPositive({ message: "image height must be positive" })
  height?: number | null;

  /**
   * 转换单张图片字段，宽高缺失时不放入键，避免服务层把 null 字符串解析为整数
   * （对应 Java ImageRequest.toMap）。
   */
  toMap(): Record<string, string> {
    const image: Record<string, string> = { url: this.url };
    if (this.width != null) {
      image.width = String(this.width);
    }
    if (this.height != null) {
      image.height = String(this.height);
    }
    return image;
  }
}

/**
 * 发布笔记请求 DTO（对应 Java NoteController.CreateNoteRequest record），
 * 携带与 Java 注解一致的校验约束与 message 文本。
 */
export class CreateNoteRequest {
  @Matches(/\S/, { message: "title is required" })
  @MaxLength(200, { message: "title must be at most 200 characters" })
  title!: string;

  @IsOptional()
  @MaxLength(10_000, { message: "content must be at most 10000 characters" })
  content?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsPositive({ message: "categoryId must be positive" })
  categoryId?: number | null;

  @IsOptional()
  @Matches(/^(PUBLIC|PRIVATE|FOLLOWERS)$/, {
    message: "visibility must be PUBLIC, PRIVATE, or FOLLOWERS",
  })
  visibility?: string | null;

  @IsOptional()
  @ArrayMaxSize(20, { message: "tags must contain at most 20 items" })
  @ArrayElements((item) => typeof item === "string" && item.trim().length > 0, {
    message: "tag must not be blank",
  })
  @ArrayElements((item) => typeof item === "string" && item.length <= 50, {
    message: "tag must be at most 50 characters",
  })
  tags?: Array<string | null> | null;

  @IsOptional()
  @ArrayMaxSize(9, { message: "images must contain at most 9 items" })
  @ValidateNested({ each: true })
  @Type(() => ImageRequest)
  images?: ImageRequest[] | null;

  /**
   * 将受校验的图片 DTO 转为服务层兼容的字符串 Map；null/空列表返回空列表
   * （对应 Java CreateNoteRequest.imageMaps）。
   */
  imageMaps(): Array<Record<string, string>> {
    if (this.images == null || this.images.length === 0) {
      return [];
    }
    return this.images.map((image) => image.toMap());
  }
}
