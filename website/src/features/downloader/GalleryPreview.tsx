import { useRef } from 'react'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  Cross2Icon,
  DownloadIcon,
  PlayIcon,
} from '@radix-ui/react-icons'
import { galleryActionLabel } from './lib/media-downloader'
import { GalleryOptions, galleryBlocked } from './GalleryOptions'
import { MediaImage } from './MediaImage'
import type { DownloadView } from './useMediaDownloader'

export function GalleryPreview({
  dialog,
  closeImage,
  preview,
  setPreview,
  count,
  image,
  motionPlayer,
  download,
  pending,
  error,
  notice,
  selected,
  setMultiple,
  toggle,
  galleryProps,
  delivery: { single, previewDelivery },
}: DownloadView['lightbox']) {
  const { settings } = galleryProps
  const swipe = useRef<{ x: number; y: number } | null>(null)

  return (
    <dialog
      ref={dialog}
      className="md-lightbox"
      aria-label="图片预览"
      onCancel={(event) => {
        event.preventDefault()
        closeImage()
      }}
      onKeyDown={(event) => {
        if ((event.target as HTMLElement).matches('input, select')) return
        if (event.key === 'ArrowLeft' && preview && preview > 1) setPreview(preview - 1)
        if (event.key === 'ArrowRight' && preview && preview < count) setPreview(preview + 1)
      }}
    >
      {image && (
        <>
          <div className="md-lightbox-top">
            <span>
              {image.index} / {count}
              {image.width && image.height ? (
                <small>
                  {image.width} × {image.height}
                </small>
              ) : null}
            </span>
            <button autoFocus aria-label="关闭图片预览" onClick={closeImage}>
              <Cross2Icon />
            </button>
          </div>
          <div
            className="md-lightbox-image"
            onTouchStart={(event) => {
              const touch = event.touches[0]
              swipe.current =
                event.touches.length === 1 &&
                count > 1 &&
                (window.visualViewport?.scale ?? 1) <= 1 &&
                event.target instanceof HTMLImageElement &&
                touch.clientX > 22 &&
                touch.clientX < window.innerWidth - 22
                  ? { x: touch.clientX, y: touch.clientY }
                  : null
            }}
            onTouchCancel={() => {
              swipe.current = null
            }}
            onTouchEnd={(event) => {
              const start = swipe.current
              swipe.current = null
              const touch = event.changedTouches[0]
              if (!start || !touch || event.touches.length) return
              const dx = touch.clientX - start.x
              if (Math.abs(dx) < Math.max(48, 1.65 * Math.abs(touch.clientY - start.y))) return
              const next = image.index + (dx < 0 ? 1 : -1)
              if (next > 0 && next <= count) setPreview(next)
            }}
          >
            <button
              aria-label="上一张图片"
              disabled={image.index <= 1}
              onClick={() => setPreview(image.index - 1)}
            >
              <ArrowLeftIcon />
            </button>
            {image.unavailable ? (
              <p>资源暂缺</p>
            ) : image.type === 'livePhoto' ? (
              <div className="md-live-stage">
                {motionPlayer?.index === image.index ? (
                  <video
                    data-no-back=""
                    key={motionPlayer.url}
                    src={motionPlayer.url}
                    poster={image.preview || image.thumbnail || undefined}
                    controls
                    playsInline
                    autoPlay
                    aria-label={`实况 ${image.index} 动态预览`}
                  />
                ) : (
                  <>
                    <MediaImage
                      key={image.thumbnail}
                      src={image.directPreview || image.directThumbnail}
                      fallback={image.preview || image.thumbnail}
                      data-no-back={count > 1 ? '' : undefined}
                      alt={`实况 ${image.index} 封面`}
                    />
                    <button
                      className="md-live-play"
                      disabled={pending}
                      onClick={() => void download([image.index], 'motion')}
                    >
                      <PlayIcon />
                      {pending ? '正在准备…' : '播放实况'}
                    </button>
                  </>
                )}
                <span className="md-live-caption">
                  {[
                    image.duration && image.duration.toFixed(2) + ' 秒',
                    image.motionWidth &&
                      image.motionHeight &&
                      '动态 ' + image.motionWidth + ' × ' + image.motionHeight,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                {(error || (pending && notice)) && <p role="status">{error || notice}</p>}
              </div>
            ) : (
              <MediaImage
                key={image.thumbnail}
                src={image.directPreview || image.directThumbnail}
                fallback={image.preview || image.thumbnail}
                data-no-back={count > 1 ? '' : undefined}
                alt={`图片 ${image.index} 大图`}
              />
            )}
            <button
              aria-label="下一张图片"
              disabled={image.index >= count}
              onClick={() => setPreview(image.index + 1)}
            >
              <ArrowRightIcon />
            </button>
          </div>
          <GalleryOptions assets={[image]} selected={single} {...galleryProps} />
          <div className="md-lightbox-foot">
            <label>
              <input
                type="checkbox"
                disabled={image.unavailable}
                checked={selected.has(image.index)}
                onChange={() => {
                  setMultiple(true)
                  toggle(image.index)
                  closeImage()
                }}
              />
              选择此图
            </label>
            <button
              className="md-primary"
              disabled={pending || galleryBlocked([image], single, settings)}
              onClick={() => void download([image.index])}
            >
              <DownloadIcon />{' '}
              {pending
                ? '正在准备'
                : galleryActionLabel(previewDelivery, 1, image.type === 'livePhoto')}
            </button>
          </div>
        </>
      )}
    </dialog>
  )
}
