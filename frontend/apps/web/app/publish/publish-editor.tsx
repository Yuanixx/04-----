/**
 * @file publish-editor.tsx
 * @brief 发布编辑器组件：标题与正文的受控输入。
 * @description 字数统计与上限截断提示；纯文本输入不做富文本注入。
 */
/**
 * 发布页文本编辑区：标题、正文、标签、可见性四个字段域。
 *
 * 职责：纯受控组件——所有值来自 form 控制器，输入只回调 setter，
 * 本组件不持有任何本地 state，也不感知上传与提交细节。
 */
import {
  MAX_CONTENT,
  MAX_TAGS,
  MAX_TITLE,
  VISIBILITY_OPTIONS,
} from "./publish-constants";
import type { PublishFormController } from "./use-publish-form";

/**
 * 标题输入域。
 * 受控 input：value 绑定 form.title，onChange 回写控制器；
 * maxLength 由 DOM 层硬截断，配合计数器形成双重上限提示。
 */
function TitleField({ form }: { form: PublishFormController }) {
  return (
    <section className="px-5 pb-3 pt-5">
      <div className="relative">
        {/* sr-only label：视觉上极简（placeholder 代替），但读屏用户仍能获知字段用途。 */}
        <label htmlFor="publish-title" className="sr-only">
          笔记标题
        </label>
        <input
          id="publish-title"
          type="text"
          // 未完成草稿水合或提交中一律禁用，防止编辑丢失或提交期间脏写。
          disabled={!form.hydrated || form.submitting}
          placeholder="给笔记起个标题..."
          value={form.title}
          onChange={(event) => form.setTitle(event.target.value)}
          // 浏览器原生截断超长输入，是业务上限的第一道防线。
          maxLength={MAX_TITLE}
          aria-describedby="publish-title-count"
          className="w-full border-none bg-transparent text-h2 font-semibold text-text-primary outline-none transition-colors duration-200 placeholder:text-text-tertiary"
        />
        {/* 字数计数器：触顶时变红（语义色），absolute 定位悬浮在输入框右下。 */}
        <span
          id="publish-title-count"
          className={`absolute -bottom-1 right-0 text-caption tabular-nums transition-colors duration-200 ${form.title.length >= MAX_TITLE ? "text-semantic-error" : "text-text-tertiary"}`}
        >
          {form.title.length}/{MAX_TITLE}
        </span>
      </div>
    </section>
  );
}

/** 正文输入域：结构与 TitleField 对称，textarea 不允许手动拉伸以保持卡片布局。 */
function ContentField({ form }: { form: PublishFormController }) {
  return (
    <section className="px-5 py-4">
      <div className="relative">
        <label htmlFor="publish-content" className="sr-only">
          笔记正文
        </label>
        <textarea
          id="publish-content"
          disabled={!form.hydrated || form.submitting}
          placeholder="写点什么… 分享你的故事、想法、经验"
          value={form.content}
          onChange={(event) => form.setContent(event.target.value)}
          rows={8}
          maxLength={MAX_CONTENT}
          aria-describedby="publish-content-count"
          className="w-full resize-none border-none bg-transparent text-body leading-relaxed text-text-primary outline-none transition-colors duration-200 placeholder:text-text-tertiary"
        />
        {/* 计数器逻辑同标题：达到上限即红色警示，tabular-nums 防止数字跳动。 */}
        <span
          id="publish-content-count"
          className={`absolute -bottom-1 right-0 text-caption tabular-nums transition-colors duration-200 ${form.content.length >= MAX_CONTENT ? "text-semantic-error" : "text-text-tertiary"}`}
        >
          {form.content.length}/{MAX_CONTENT}
        </span>
      </div>
    </section>
  );
}

/** 单个标签胶囊；删除按钮显式 type="button"，避免在表单内触发默认 submit。 */
function TagChip({
  tag,
  onRemove,
}: {
  tag: string;
  onRemove: (tag: string) => void;
}) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-primary-50 px-3 py-1 text-caption font-medium text-primary">
      {tag}
      <button
        type="button"
        onClick={() => onRemove(tag)}
        className="ml-0.5 transition-colors hover:text-primary-dark"
        // 独立 aria-label：读屏用户听到"删除标签 xx"而非无意义的"✕"。
        aria-label={`删除标签 ${tag}`}
      >
        ✕
      </button>
    </span>
  );
}

/** 标签编辑域：已选标签列表 + 回车添加的输入框，数量上限 MAX_TAGS。 */
function TagsField({ form }: { form: PublishFormController }) {
  return (
    // fieldset + aria-labelledby 把"标签"标题与内容关联为同一可访问分组。
    <section className="px-5 py-4" aria-labelledby="publish-tags-label">
      <div className="mb-2 flex items-center gap-2">
        <span
          id="publish-tags-label"
          className="text-small font-medium text-text-secondary"
        >
          标签
        </span>
        {/* 已选数量 / 上限，帮助用户判断还能添加几个。 */}
        <span className="text-caption tabular-nums text-text-tertiary">
          {form.tags.length}/{MAX_TAGS}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {/* key 用标签文本本身：标签唯一（去重保证），无需引入 index。 */}
        {form.tags.map((tag) => (
          <TagChip key={tag} tag={tag} onRemove={form.removeTag} />
        ))}
        {/* 达到上限后隐藏输入框而非禁用，明确传达"不能再加"。 */}
        {form.tags.length < MAX_TAGS && (
          <div className="flex items-center gap-1">
            <input
              aria-label="添加标签"
              type="text"
              disabled={!form.hydrated || form.submitting}
              value={form.tagInput}
              onChange={(event) => form.setTagInput(event.target.value)}
              onKeyDown={(event) => {
                // 回车即确认：preventDefault 阻止在表单里触发隐式提交。
                if (event.key === "Enter") {
                  event.preventDefault();
                  form.addTag();
                }
              }}
              placeholder="输入标签后回车"
              maxLength={20}
              className="w-120 rounded-full border border-border bg-surface px-3 py-1 text-caption text-text-primary outline-none transition-colors placeholder:text-text-tertiary focus:border-primary-300"
              style={{ width: "120px" }}
            />
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * 可见性选择域。
 * 用 button + aria-pressed 模拟单选组（而非原生 radio）：
 * 样式完全可控，同时保留"当前选中项"的无障碍语义。
 */
function VisibilityField({ form }: { form: PublishFormController }) {
  return (
    <fieldset className="px-5 py-4">
      <legend className="mb-2 text-small font-medium text-text-secondary">
        可见性
      </legend>
      <div className="flex gap-2">
        {VISIBILITY_OPTIONS.map((option) => (
          <button
            type="button"
            key={option.value}
            onClick={() => form.setVisibility(option.value)}
            disabled={!form.hydrated || form.submitting}
            // aria-pressed 表达开关态，读屏可感知当前选中项。
            aria-pressed={form.visibility === option.value}
            className={`rounded-lg px-4 py-1.5 text-caption font-medium transition-all duration-200 ${form.visibility === option.value ? "bg-primary text-white shadow-sm" : "bg-neutral text-text-tertiary hover:bg-gray-100"}`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

/** 发布页文本、标签和可见性编辑区；上传区由独立组件管理。 */
export function PublishEditor({ form }: { form: PublishFormController }) {
  return (
    <>
      <TitleField form={form} />
      {/* 各字段域之间的细分隔线（左右留白由 mx-5 控制）。 */}
      <div className="mx-5 border-t border-border" />
      <ContentField form={form} />
      <div className="mx-5 border-t border-border" />
      <TagsField form={form} />
      <div className="mx-5 border-t border-border" />
      <VisibilityField form={form} />
      <div className="mx-5 border-t border-border" />
    </>
  );
}
