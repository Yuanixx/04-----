/**
 * @file featured-recommendations.tsx
 * @brief 首页精选推荐区块：精选轮播与运营位的编排。
 * @description 拉取精选数据并交给轮播组件；数据为空时整块不渲染。
 */
"use client";

import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import type { FocusEvent, KeyboardEvent, MouseEvent } from "react";
import { HOME_MOCK_NOTES } from "@/lib/mock-notes";
import { FeaturedCard } from "./_home/featured-card";
import {
  SLOT_CLASS_NAMES,
  SLOT_Z_INDEX,
  type FeaturedSlot,
} from "./_home/featured-model";
import {
  useFeaturedCarousel,
  type FeaturedCarouselController,
} from "./_home/use-featured-carousel";

/**
 * 首页精选推荐区（FeaturedRecommendations）：五槽位中心加权轮播的视图层。
 *
 * 页面角色：首页 hero 下方的精选板块，由 CategoryFeed 以 ReactNode slot 引入。
 *
 * 上游：HOME_MOCK_NOTES 静态数据 + useFeaturedCarousel 控制器
 * （状态机与手势逻辑全部收敛在 hook 内，本文件只做视图编排）。
 * 下游：FeaturedCard 单卡渲染；无对外数据输出。
 *
 * 关键设计决策：
 * - hover/focus 即暂停自动播放（WCAG 2.2.2 可暂停原则）；blur 需检查 relatedTarget
 *   是否仍在轮播内，避免内部焦点往返被误判为离开；
 * - 键盘 ←/→/Home/End 导航集中映射；侧槽以 role=button + Enter/Space 激活；
 * - 仅 |offset|<=1 的槽位挂载媒体，远端槽位零图片网络开销。
 *
 * 特殊约束：槽位定位/层级一律查 SLOT_CLASS_NAMES/SLOT_Z_INDEX 表，
 * 禁止在 JSX 里散落定位魔法值。
 */

/**
 * 渲染精选轮播区块并接管 hover/focus 暂停语义。
 *
 * @returns 带 carousel region 角色的 section：鼠标进入或内部获得焦点即暂停
 *          自动播放，焦点真正离开整个区域才恢复；无网络副作用。
 */
export function FeaturedRecommendations() {
  const carousel = useFeaturedCarousel(HOME_MOCK_NOTES);

  return (
    <section
      className="overflow-hidden bg-neutral py-6 sm:py-8 xl:py-10"
      role="region"
      aria-roledescription="carousel"
      aria-labelledby="featured-recommendations-title"
      data-testid="featured-carousel"
      data-active-note-id={carousel.activeNote.id}
      // 指针悬停暂停：满足“移动/自动更新内容必须可暂停”的无障碍要求。
      onMouseEnter={() => carousel.setHovered(true)}
      onMouseLeave={() => carousel.setHovered(false)}
      // focus 不冒泡但捕获阶段可拦截：子元素任意聚焦都会先经过这里。
      onFocusCapture={() => carousel.setFocusWithin(true)}
      onBlurCapture={(event) =>
        handleCarouselBlur(event, carousel.setFocusWithin)
      }
    >
      <CarouselHeader carousel={carousel} />
      <CarouselTrack carousel={carousel} />
    </section>
  );
}

/**
 * blur 捕获回调：仅当焦点真正离开轮播区域时解除 focus 暂停。
 * relatedTarget 为空（点击空白处失焦）同样视为离开；
 * 内部元素间移动焦点时 relatedTarget 仍在区域内，保持暂停不抖动。
 */
function handleCarouselBlur(
  event: FocusEvent<HTMLElement>,
  setFocusWithin: (focused: boolean) => void,
) {
  const nextTarget = event.relatedTarget;
  if (!nextTarget || !event.currentTarget.contains(nextTarget as Node)) {
    setFocusWithin(false);
  }
}

/** 标题区 + 控制按钮组；aria-labelledby 与 section 的 carousel 角色关联。 */
function CarouselHeader({
  carousel,
}: {
  carousel: FeaturedCarouselController;
}) {
  return (
    <div className="mx-auto flex max-w-[1180px] items-end justify-between gap-4 px-3 sm:px-6 xl:px-8">
      <div>
        <p className="mb-1 text-xs font-semibold uppercase tracking-[0.18em] text-primary">
          For you
        </p>
        <h2
          id="featured-recommendations-title"
          className="text-xl font-bold tracking-tight text-text-primary sm:text-2xl"
        >
          精选推荐
        </h2>
        <p className="mt-1 text-sm text-text-secondary">
          从今天的灵感里，为你挑出值得一看的内容
        </p>
      </div>
      <CarouselControls carousel={carousel} />
    </div>
  );
}

/**
 * 上一条 / 暂停-继续 / 下一条按钮组。
 * reducedMotion 时暂停按钮禁用——系统已抑制动效，无需再手动暂停；
 * aria-label 三态文案 + aria-pressed 让读屏器准确理解当前播放状态。
 */
function CarouselControls({
  carousel,
}: {
  carousel: FeaturedCarouselController;
}) {
  /**
   * 暂停/继续切换。
   * 恢复后主动 blur 按钮：按钮若保持焦点，focusWithin 仍为 true，
   * autoPlaying 的 AND 条件会立即否决恢复，自动播放将无法生效。
   */
  function toggleAutoPlay(event: MouseEvent<HTMLButtonElement>) {
    if (carousel.userPaused) {
      carousel.resumeAutoPlay();
      event.currentTarget.blur();
      return;
    }
    carousel.pauseAutoPlay();
  }

  // 三态文案：系统减动效 > 用户暂停 > 运行中，与按钮禁用/图标状态一一对应。
  const autoPlayLabel = carousel.reducedMotion
    ? "系统已启用减少动态效果"
    : carousel.userPaused
      ? "继续自动播放"
      : "暂停自动播放";

  return (
    <div className="flex shrink-0 items-center gap-1.5" aria-label="轮播控制">
      <CarouselButton label="上一条精选推荐" onClick={carousel.showPrevious}>
        <ChevronLeft className="size-5" strokeWidth={1.8} aria-hidden="true" />
      </CarouselButton>
      <button
        type="button"
        onClick={toggleAutoPlay}
        disabled={carousel.reducedMotion}
        className="flex size-9 items-center justify-center rounded-full bg-white text-xs font-semibold text-text-primary shadow-sm ring-1 ring-black/[0.06] transition hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-default disabled:text-text-tertiary sm:size-10"
        aria-label={autoPlayLabel}
        aria-pressed={carousel.userPaused || carousel.reducedMotion}
      >
        {carousel.userPaused || carousel.reducedMotion ? (
          <Play
            className="size-4"
            fill="currentColor"
            strokeWidth={1.8}
            aria-hidden="true"
          />
        ) : (
          <Pause
            className="size-4"
            fill="currentColor"
            strokeWidth={1.8}
            aria-hidden="true"
          />
        )}
      </button>
      <CarouselButton label="下一条精选推荐" onClick={carousel.showNext}>
        <ChevronRight className="size-5" strokeWidth={1.8} aria-hidden="true" />
      </CarouselButton>
    </div>
  );
}

/** 通用圆形图标按钮；label 必传，作为读屏器唯一可读名称。 */
function CarouselButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex size-9 items-center justify-center rounded-full bg-white text-lg text-text-primary shadow-sm ring-1 ring-black/[0.06] transition hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:size-10"
      aria-label={label}
    >
      {children}
    </button>
  );
}

/**
 * 轮播轨道：绝对定位槽位容器 + 读屏实时播报。
 * tabIndex=0 使轨道可聚焦，方向键导航才有入口；sr-only 行播报当前笔记标题，
 * 自动播放期间 aria-live="off" 抑制播报噪音，暂停后才允许 polite 播报。
 */
function CarouselTrack({ carousel }: { carousel: FeaturedCarouselController }) {
  return (
    <div
      aria-labelledby="featured-recommendations-title"
      className="relative mx-auto h-[400px] max-w-[1180px] overflow-hidden outline-none sm:h-[450px] xl:h-[490px]"
      tabIndex={0}
      onKeyDown={(event) => handleTrackKeyDown(event, carousel)}
    >
      {carousel.visibleSlots.map((slot) => (
        <CarouselSlot key={slot.note.id} slot={slot} goTo={carousel.goTo} />
      ))}
      <p
        className="sr-only"
        aria-live={carousel.autoPlaying ? "off" : "polite"}
        aria-atomic="true"
      >
        当前精选推荐：{carousel.activeNote.title}
      </p>
    </div>
  );
}

/**
 * 轨道键盘导航映射：←/→ 切换相邻，Home/End 跳首尾。
 * 命中按键即 preventDefault，阻止页面横向滚动等默认行为。
 */
function handleTrackKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  carousel: FeaturedCarouselController,
) {
  // 以键名为查表键的动作映射，避免 if-else 链；未命中按键自然落空。
  const actions: Partial<Record<string, () => void>> = {
    ArrowLeft: carousel.showPrevious,
    ArrowRight: carousel.showNext,
    Home: () => carousel.goTo(0),
    End: () => carousel.goTo(carousel.noteCount - 1),
  };
  const action = actions[event.key];
  if (action) {
    event.preventDefault();
    action();
  }
}

/**
 * 单个槽位：中心槽（offset=0）为静态展示，侧槽为可点击/可聚焦的跳转按钮。
 * renderMedia 仅在 |offset|<=1 时为 true——远端槽位不挂载图片节点。
 */
function CarouselSlot({
  slot,
  goTo,
}: {
  slot: FeaturedSlot;
  goTo: (index: number) => void;
}) {
  const isActive = slot.offset === 0;
  // 中心与紧邻两槽可见性最高，值得加载媒体；两端槽仅作空间暗示。
  const renderMedia = Math.abs(slot.offset) <= 1;
  // 过渡参数：450ms + ease-out-expo 风格曲线（快出缓收、轻微过冲），
  // 兼顾轮换节奏与高级感；motion-reduce:transition-none 尊重系统减动效。
  const className = `absolute left-1/2 top-1/2 w-[58vw] max-w-[226px] -translate-y-1/2 transform-gpu transition-[transform,opacity,filter] duration-[450ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none sm:w-[260px] sm:max-w-none xl:w-[290px] ${SLOT_CLASS_NAMES[slot.offset]} ${SLOT_Z_INDEX[slot.offset]}`;

  return (
    <div className={className}>
      {isActive ? (
        <div
          className="block rounded-xl"
          aria-label={`精选预览：${slot.note.title}`}
        >
          <FeaturedCard note={slot.note} isActive renderMedia />
        </div>
      ) : (
        // div 模拟按钮：槽位本质是“跳转到该笔记”的控件，
        // 需手动补 role/tabIndex 与键盘激活（见 activateSlotWithKeyboard）。
        <div
          role="button"
          tabIndex={0}
          onClick={() => goTo(slot.index)}
          onKeyDown={(event) =>
            activateSlotWithKeyboard(event, () => goTo(slot.index))
          }
          className="block w-full cursor-pointer rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-4"
          aria-label={`切换到精选笔记：${slot.note.title}`}
        >
          <FeaturedCard
            note={slot.note}
            isActive={false}
            renderMedia={renderMedia}
          />
        </div>
      )}
    </div>
  );
}

/**
 * 侧槽键盘激活：Enter 或 Space 触发 goTo；
 * Space 必须 preventDefault，否则页面会随按键滚动。
 */
function activateSlotWithKeyboard(
  event: KeyboardEvent<HTMLDivElement>,
  activate: () => void,
) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    activate();
  }
}
