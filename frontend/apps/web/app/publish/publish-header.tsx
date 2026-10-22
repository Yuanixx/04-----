/**
 * @file publish-header.tsx
 * @brief 发布页头部组件：取消、发布按钮与发布中状态。
 * @description props 为可发布性与提交回调；发布中禁用双按钮防重复提交。
 */
import type { PublishFormController } from "./use-publish-form";

function SubmitSpinner() {
  return (
    <svg
      className="h-4 w-4 animate-spin"
      fill="none"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <circle
        className="opacity-25"
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="4"
      />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
      />
    </svg>
  );
}

/** 发布页标题与主提交入口，按钮状态由表单控制器统一计算。 */
export function PublishHeader({ form }: { form: PublishFormController }) {
  return (
    <header className="mb-8 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
      <p className="text-xs font-semibold uppercase tracking-[0.16em] text-primary">
        Moment Studio
      </p>
      <button
        type="button"
        onClick={form.handleSubmit}
        disabled={!form.canSubmit}
        aria-busy={form.submitting || form.uploading}
        className={`inline-flex shrink-0 items-center gap-2 rounded-xl px-5 py-2.5 text-small font-medium transition-all duration-200 active:scale-[0.97] ${
          form.canSubmit
            ? "bg-primary text-on-primary shadow-sm hover:bg-primary-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
            : "cursor-not-allowed bg-gray-100 text-text-tertiary"
        }`}
      >
        {form.submitting ? (
          <>
            <SubmitSpinner />
            <span>发布中...</span>
          </>
        ) : (
          <span>发布</span>
        )}
      </button>
      <h1 className="text-2xl font-semibold tracking-tight text-text-primary sm:text-3xl">
        发布笔记
      </h1>
      <p className="col-span-2 text-sm text-text-secondary">
        记录此刻，和愿意看到它的人分享。
      </p>
    </header>
  );
}

/** 紧邻编辑器展示可重试错误，不清空任何草稿字段。 */
export function PublishError({ message }: { message: string }) {
  if (!message) return null;
  return (
    <div
      className="mb-6 flex items-start gap-2 rounded-lg border border-red-100 bg-red-50 p-3 text-sm text-semantic-error"
      role="alert"
      aria-live="polite"
    >
      <svg
        className="mt-0.5 h-4 w-4 shrink-0"
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
        strokeWidth={2}
        aria-hidden="true"
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
        />
      </svg>
      <span>{message}</span>
    </div>
  );
}
