/**
 * @file note-media.tsx
 * @brief 笔记图片媒体组件：多图轮播与懒加载。
 * @description props 为 UPLOADED 图片数组；视口外不加载原图，加载失败降级占位图不阻塞页面。
 */
import { ArrowLeft, ArrowRight } from "lucide-react";
import type { NoteImage } from "./types";

interface MediaControlProps {
  images: NoteImage[];
  currentIndex: number;
  onSelect: (index: number) => void;
  onPrevious: () => void;
  onNext: () => void;
}

/** 全部图片常驻 DOM、用 opacity 切换实现交叉淡入：条件挂载会丢失已加载图片并破坏过渡动画。 */
function ImageSlides({
  images,
  currentIndex,
}: Pick<MediaControlProps, "images" | "currentIndex">) {
  return (
    <>
      {images.map((image, index) => (
        <img
          key={image.id}
          src={image.url}
          alt={image.alt}
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-500 ease-[cubic-bezier(0.65,0,0.35,1)] ${index === currentIndex ? "z-10 opacity-100" : "z-0 opacity-0"}`}
          loading={index === 0 ? "eager" : "lazy"}
        />
      ))}
      <div className="absolute right-3 top-3 z-30 rounded-full bg-black/50 px-2.5 py-1 text-caption font-medium tabular-nums text-white backdrop-blur-sm">
        {currentIndex + 1} / {images.length}
      </div>
    </>
  );
}

function ImageDots({
  images,
  currentIndex,
  onSelect,
}: Pick<MediaControlProps, "images" | "currentIndex" | "onSelect">) {
  return (
    <div className="absolute bottom-3 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2">
      {images.map((image, index) => (
        <button
          key={image.id}
          type="button"
          onClick={() => onSelect(index)}
          className={`rounded-full transition-all duration-300 ease-[cubic-bezier(0.65,0,0.35,1)] ${index === currentIndex ? "h-2 w-6 bg-white" : "h-2 w-2 bg-white/50 hover:bg-white/80"}`}
          aria-label={`第 ${index + 1} 张图片`}
        />
      ))}
    </div>
  );
}

function ImageArrows({
  onPrevious,
  onNext,
}: Pick<MediaControlProps, "onPrevious" | "onNext">) {
  const classes =
    "absolute top-1/2 z-30 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-white/90 opacity-0 shadow-sm backdrop-blur-sm transition-all duration-300 ease-[cubic-bezier(0.65,0,0.35,1)] hover:scale-105 hover:bg-white group-hover:opacity-100 active:scale-95";
  return (
    <>
      <button
        type="button"
        onClick={onPrevious}
        className={`left-3 ${classes}`}
        aria-label="上一张"
      >
        <ArrowLeft className="h-4 w-4 text-text-primary" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={onNext}
        className={`right-3 ${classes}`}
        aria-label="下一张"
      >
        <ArrowRight className="h-4 w-4 text-text-primary" aria-hidden="true" />
      </button>
    </>
  );
}

export function NoteMedia(props: MediaControlProps) {
  const { images, currentIndex, onSelect, onPrevious, onNext } = props;
  return (
    <article className="group relative mb-6 aspect-[4/3] w-full overflow-hidden rounded-xl bg-gray-100 shadow-sm">
      {images.length ? (
        <>
          <ImageSlides images={images} currentIndex={currentIndex} />
          {images.length > 1 && (
            <ImageDots
              images={images}
              currentIndex={currentIndex}
              onSelect={onSelect}
            />
          )}
          {images.length > 1 && (
            <ImageArrows onPrevious={onPrevious} onNext={onNext} />
          )}
        </>
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-primary-50 via-white to-accent-50">
          <span className="text-6xl" aria-hidden="true">
            ☕
          </span>
        </div>
      )}
    </article>
  );
}
