/**
 * @file moment-footer.tsx
 * @brief 页脚组件：备案信息与站点链接。
 * @description 静态展示组件；链接目标集中在 site-url 维护。
 */
"use client";

// 全站页脚根据认证快照生成账户链接；移动端分组可折叠，桌面端保持展开。无 href
// 的法律/帮助占位项渲染为文本，避免制造指向 `#` 的假导航和无意义爬虫链接。

import { useState } from "react";
import Link from "next/link";
import { ArrowRight, ChevronDown, Mail } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";

/** 页脚条目；href 缺失表示当前仅展示标签而不提供虚假链接。 */
interface FooterItem {
  label: string;
  href?: string;
}

/** 一组响应式页脚导航。 */
interface FooterGroup {
  label: string;
  items: FooterItem[];
}

/** 根据已水合身份生成稳定的账户目标，未登录的私有入口统一跳登录。 */
function createNavGroups(
  isAuthenticated: boolean,
  userId: number | null,
): FooterGroup[] {
  const hasProfile = isAuthenticated && userId !== null;

  return [
    {
      label: "探索",
      items: [
        { label: "首页", href: "/" },
        { label: "发现", href: "/search" },
        { label: "发布", href: "/publish" },
      ],
    },
    {
      label: "账户",
      items: hasProfile
        ? [
            { label: "通知", href: "/notifications" },
            { label: "我的", href: `/profile/${userId}` },
          ]
        : [
            { label: "登录", href: "/login" },
            { label: "通知", href: "/notifications" },
            { label: "我的", href: "/login" },
          ],
    },
    {
      label: "更多",
      items: [
        { label: "个性化发现", href: "#capabilities" },
        { label: "Moment Plus", href: "#moment-plus" },
        ...(!hasProfile
          ? [{ label: "注册账号", href: "/login?mode=register" }]
          : []),
      ],
    },
  ];
}

const LEGAL_ITEMS: FooterItem[] = [
  { label: "Privacy Policy" },
  { label: "Terms of Use" },
  { label: "Cookie Policy" },
];

/** 在可点击 Link 与纯文本占位之间保持一致排版。 */
function FooterItems({
  items,
  muted = false,
}: {
  items: FooterItem[];
  muted?: boolean;
}) {
  return items.map((item) =>
    item.href ? (
      <Link
        key={item.label}
        href={item.href}
        className={`${muted ? "text-[#6b7280]" : "text-[#4b5563]"} transition-colors hover:text-primary`}
      >
        {item.label}
      </Link>
    ) : (
      <span
        key={item.label}
        className={muted ? "text-[#6b7280]" : "text-[#4b5563]"}
      >
        {item.label}
      </span>
    ),
  );
}

export function MomentFooter() {
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const { isAuthenticated, user } = useAuth();
  const navGroups = createNavGroups(isAuthenticated, user?.id ?? null);
  const mobileGroups = [...navGroups, { label: "法律", items: LEGAL_ITEMS }];

  return (
    <footer
      data-testid="moment-footer"
      className="w-full border-t border-[#dedbd4] bg-[#f2f0ea] text-[#1f2937]"
      aria-labelledby="moment-footer-title"
    >
      <div className="mx-auto max-w-[1180px] px-5 py-14 sm:px-8 md:py-16">
        <div className="flex flex-col items-center text-center md:hidden">
          <span
            className="flex size-14 items-center justify-center rounded-lg border border-white/80 bg-white/65 text-primary shadow-sm"
            aria-hidden="true"
          >
            <Mail className="size-5" />
          </span>
          <h2
            id="moment-footer-title"
            className="mt-5 text-3xl font-semibold leading-tight sm:text-4xl"
          >
            把下一次灵感留在这里
          </h2>
          <p className="mt-3 max-w-xl text-sm leading-6 text-[#6b7280] sm:text-base">
            继续发现感兴趣的内容，或发布自己的记录。
          </p>
          <div className="mt-6 flex w-full max-w-sm flex-col gap-2 sm:w-auto sm:max-w-none sm:flex-row">
            <Link
              href="/search"
              className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-5 text-sm font-semibold text-white hover:bg-primary-dark"
            >
              去发现 <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
            <Link
              href="/publish"
              className="inline-flex min-h-11 items-center justify-center rounded-lg border border-[#d1cec6] bg-white/70 px-5 text-sm font-semibold text-[#374151] hover:bg-white"
            >
              发布笔记
            </Link>
          </div>
        </div>

        <div className="hidden grid-cols-[1fr_1fr_1fr_1.5fr] gap-8 md:grid">
          {navGroups.map((group) => (
            <nav key={group.label} aria-label={group.label}>
              <h3 className="text-xs font-semibold text-[#6b7280]">
                {group.label}
              </h3>
              <div className="mt-4 flex flex-col gap-3">
                <FooterItems items={group.items} />
              </div>
            </nav>
          ))}
          <div>
            <div className="flex items-center gap-3">
              <span className="flex size-9 items-center justify-center rounded-lg bg-primary text-sm font-bold text-white">
                M
              </span>
              <span className="text-xl font-semibold">Moment</span>
            </div>
            <p className="mt-4 max-w-sm text-sm leading-6 text-[#6b7280]">
              围绕兴趣、创作者与真实内容构建的发现社区。
            </p>
            {isAuthenticated && user ? (
              <Link
                href={`/profile/${user.id}`}
                className="mt-5 inline-flex min-h-10 items-center gap-2 rounded-lg border border-[#d1cec6] bg-white/60 px-4 text-sm font-medium hover:bg-white"
              >
                查看我的主页{" "}
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            ) : (
              <Link
                href="/login?mode=register"
                className="mt-5 inline-flex min-h-10 items-center gap-2 rounded-lg border border-[#d1cec6] bg-white/60 px-4 text-sm font-medium hover:bg-white"
              >
                创建账号 <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            )}
          </div>
        </div>

        <div className="mt-12 divide-y divide-[#d7d3cb] border-y border-[#d7d3cb] md:hidden">
          {mobileGroups.map((group, index) => {
            const open = openGroup === group.label;
            const panelId = `moment-footer-group-${index}`;
            return (
              <div key={group.label}>
                <button
                  type="button"
                  onClick={() => setOpenGroup(open ? null : group.label)}
                  className="flex min-h-13 w-full items-center justify-between py-3 text-left text-sm font-semibold"
                  aria-expanded={open}
                  aria-controls={panelId}
                >
                  {group.label}
                  <ChevronDown
                    className={`size-4 transition-transform ${open ? "rotate-180" : ""}`}
                    aria-hidden="true"
                  />
                </button>
                <div
                  className={`grid overflow-hidden transition-[grid-template-rows] duration-200 ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}
                >
                  <div
                    id={panelId}
                    className="min-h-0"
                    inert={open ? undefined : true}
                    aria-hidden={!open}
                  >
                    <div
                      className="flex flex-col gap-3 pb-5 text-sm"
                      role="group"
                      aria-label={`${group.label}链接`}
                      data-testid={
                        group.label === "法律"
                          ? "footer-mobile-legal"
                          : undefined
                      }
                    >
                      <FooterItems items={group.items} muted />
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-12 hidden items-center justify-between gap-8 border-t border-[#d7d3cb] pt-6 text-xs text-[#6b7280] md:flex">
          <p>(c) 2026 Moment. All rights reserved.</p>
          <div
            className="flex flex-wrap justify-end gap-x-5 gap-y-2"
            aria-label="法律信息"
            data-testid="footer-desktop-legal"
          >
            <FooterItems items={LEGAL_ITEMS} muted />
          </div>
        </div>

        <div className="mt-8 flex items-center gap-3 rounded-lg border border-[#dedbd4] bg-white/60 p-5 md:hidden">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary text-sm font-bold text-white">
            M
          </span>
          <div className="min-w-0">
            <p className="text-lg font-semibold">Moment</p>
            <p className="mt-1 text-xs leading-5 text-[#6b7280]">
              (c) 2026 Moment. All rights reserved.
            </p>
          </div>
        </div>
      </div>
    </footer>
  );
}
