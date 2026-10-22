/**
 * @file profile-edit-form.tsx
 * @brief 资料编辑表单组件：昵称/头像/简介/性别的编辑与提交。
 * @description 受控表单 + 客户端校验；提交中禁用按钮防重复，成功后刷新资料视图。
 */
/** 资料编辑表单：受控字段（昵称/性别/简介），长度上限与后端校验一致。 */
import { Save } from "lucide-react";
import type { FormEvent } from "react";
import type { ProfileDraft, UserProfile } from "./types";

interface ProfileEditFormProps {
  draft: ProfileDraft;
  saving: boolean;
  error: string;
  onChange: (field: keyof ProfileDraft, value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export function ProfileEditForm({
  draft,
  saving,
  error,
  onChange,
  onSubmit,
}: ProfileEditFormProps) {
  return (
    <form
      onSubmit={onSubmit}
      className="mt-6 border-t border-border pt-5"
      aria-label="编辑个人资料"
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="text-xs font-medium text-text-secondary">
          昵称
          <input
            value={draft.nickname}
            maxLength={50}
            onChange={(event) => onChange("nickname", event.target.value)}
            className="mt-1.5 h-10 w-full rounded-lg border border-gray-300 bg-white px-3 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary-50"
          />
        </label>
        <label className="text-xs font-medium text-text-secondary">
          性别
          <select
            value={draft.gender}
            onChange={(event) =>
              onChange("gender", event.target.value as UserProfile["gender"])
            }
            className="mt-1.5 h-10 w-full rounded-lg border border-gray-300 bg-white px-3 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary-50"
          >
            <option value="UNKNOWN">未设置</option>
            <option value="FEMALE">女</option>
            <option value="MALE">男</option>
            <option value="OTHER">其他</option>
          </select>
        </label>
        <label className="text-xs font-medium text-text-secondary sm:col-span-2">
          简介
          <textarea
            value={draft.bio}
            maxLength={500}
            rows={3}
            onChange={(event) => onChange("bio", event.target.value)}
            className="mt-1.5 w-full resize-none rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm leading-6 outline-none focus:border-primary focus:ring-2 focus:ring-primary-50"
          />
        </label>
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-end gap-3">
        {error && (
          <p className="mr-auto text-xs text-semantic-error" role="alert">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={saving || !draft.nickname.trim()}
          className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-dark disabled:opacity-50"
        >
          <Save className="size-4" aria-hidden="true" />
          {saving ? "保存中" : "保存资料"}
        </button>
      </div>
    </form>
  );
}
