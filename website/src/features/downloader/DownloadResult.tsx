import {
  CheckIcon,
  DownloadIcon,
  ExternalLinkIcon,
  ImageIcon,
  PlayIcon,
} from '@radix-ui/react-icons'
import { GalleryOptions, LivePhotoGuide, galleryBlocked } from './GalleryOptions'
import { galleryActionLabel, gallerySummary, mediaDuration } from './lib/media-downloader'
import { MediaImage } from './MediaImage'
import type { DownloadView } from './useMediaDownloader'

type ResultProps = NonNullable<DownloadView['media']>
export function DownloadResult(props: ResultProps) {
  const {
    result,
    count,
    delivery: { galleryAction, selection },
  } = props
  const biliGallery = result.platform === 'bilibili' && result.kind === 'images'
  return (
    <section className="md-result" data-back-surface="" aria-label="解析结果">
      <div className="md-result-heading">
        {result.avatar ? (
          <MediaImage
            key={result.avatar}
            className="md-avatar"
            src={result.directAvatar}
            fallback={result.avatar}
            alt=""
            decoding="async"
          />
        ) : (
          <span className="md-platform-icon">
            {{ bilibili: 'B', douyin: '抖', xiaohongshu: '红' }[result.platform]}
          </span>
        )}
        <div className="md-result-title">
          <p>
            {result.author}
            <span>
              {' '}
              · {{ douyin: '抖音', bilibili: '哔哩哔哩', xiaohongshu: '小红书' }[result.platform]}
            </span>
          </p>
          <h2>{result.title}</h2>
          <p>
            {result.kind === 'images'
              ? (biliGallery ? '图文动态 · ' : '') + gallerySummary(result.assets)
              : `${count > 1 ? `共 ${count} 个分 P` : '视频'} · 最高可用画质`}
          </p>
        </div>
        <a className="md-origin" href={result.url} target="_blank" rel="noreferrer">
          原作品 <ExternalLinkIcon />
        </a>
      </div>

      {result.kind === 'images' ? <ImageGallery {...props} /> : <VideoParts {...props} />}
      {result.kind === 'images' && galleryAction.liveMode !== 'pvt' && (
        <p className="md-result-note">
          {selection.mode === 'album' ? '多文件可分组保存' : '多个文件会打包为 ZIP'}
        </p>
      )}
    </section>
  )
}

function ImageGallery({
  result,
  galleryProps,
  selected,
  setSelected,
  multiple,
  setMultiple,
  all,
  selectAll,
  available,
  pending,
  download,
  openImage,
  toggle,
  guideJob,
  liveCount,
  delivery: { galleryAction },
}: ResultProps) {
  const { checking, settings } = galleryProps
  const order = new Map([...selected].sort((a, b) => a - b).map((id, index) => [id, index + 1]))

  return (
    <div className="md-gallery">
      <GalleryOptions assets={result.assets} selected={selected} {...galleryProps} />
      <div className={`md-toolbar${multiple ? ' md-selecting' : ''}`}>
        <div>
          <button
            className={multiple ? 'is-active' : ''}
            aria-pressed={multiple}
            onClick={() => {
              setMultiple(!multiple)
              if (multiple) setSelected(new Set())
            }}
          >
            <CheckIcon /> {multiple ? '退出多选' : '多选'}
          </button>
          {multiple && (
            <label className="md-check">
              <input
                ref={selectAll}
                type="checkbox"
                checked={all}
                onChange={() => setSelected(all ? new Set() : new Set(available))}
              />
              全选
            </label>
          )}
          <span className="md-selection">
            {multiple
              ? `已选 ${selected.size} 张`
              : liveCount
                ? '点击查看图片或播放实况'
                : '点击图片查看大图'}
          </span>
        </div>
        <button
          className="md-primary"
          disabled={!selected.size || pending || galleryBlocked(result.assets, selected, settings)}
          onClick={() => void download([...selected])}
        >
          <DownloadIcon />{' '}
          {pending ? '正在准备…' : galleryActionLabel(galleryAction, selected.size)}
        </button>
      </div>
      {guideJob && <LivePhotoGuide key={guideJob} />}
      <div className="md-image-grid">
        {result.assets.map((asset) => (
          <div
            key={asset.index}
            className={`md-image-tile${selected.has(asset.index) ? ' is-selected' : ''}`}
          >
            <button
              className="md-thumbnail"
              disabled={asset.unavailable}
              onClick={() => (multiple ? toggle(asset.index) : openImage(asset.index))}
              aria-label={`${multiple ? (selected.has(asset.index) ? '取消选择' : '选择') : '预览'}${asset.type === 'livePhoto' ? '实况' : '图片'} ${asset.index}`}
              aria-pressed={multiple ? selected.has(asset.index) : undefined}
            >
              {asset.thumbnail ? (
                <MediaImage
                  key={asset.thumbnail}
                  src={asset.directThumbnail}
                  fallback={asset.thumbnail}
                  alt={`图片 ${asset.index}`}
                  loading={asset.index <= 6 ? 'eager' : 'lazy'}
                  decoding="async"
                />
              ) : (
                <span className="md-placeholder">
                  {asset.unavailable ? '资源暂缺' : '暂无封面'}
                </span>
              )}
              {asset.unavailable && asset.thumbnail && (
                <span className="md-live-badge">资源暂缺</span>
              )}
              {asset.motionStatus && !asset.unavailable && (
                <span className="md-live-badge">
                  {checking
                    ? '检查中'
                    : asset.motionStatus === 'missing'
                      ? '动态片段暂缺'
                      : '动态待确认'}
                </span>
              )}
              <span className="md-image-number">{asset.index}</span>
              {asset.type === 'livePhoto' && (
                <span className="md-live-badge">
                  <PlayIcon />
                  {asset.photoUnavailable ? '仅视频' : '实况'}
                  {asset.duration ? ' · ' + asset.duration.toFixed(1) + ' 秒' : ''}
                </span>
              )}
              <span className="md-image-open">
                {multiple ? (
                  <>
                    <CheckIcon /> {selected.has(asset.index) ? '取消选择' : '选中图片'}
                  </>
                ) : (
                  <>
                    {asset.type === 'livePhoto' ? <PlayIcon /> : <ImageIcon />}
                    {asset.type === 'livePhoto' ? '查看实况' : '查看大图'}
                  </>
                )}
              </span>
            </button>
            {multiple && !asset.unavailable && (
              <label className="md-tile-check">
                <input
                  type="checkbox"
                  aria-label={`选择图片 ${asset.index}`}
                  checked={selected.has(asset.index)}
                  onChange={() => toggle(asset.index)}
                />
                <span>{order.get(asset.index) ?? <CheckIcon />}</span>
              </label>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

function VideoParts({
  result,
  count,
  selectAll,
  all,
  setSelected,
  available,
  selected,
  toggle,
  pending,
  download,
  saveMode,
}: ResultProps) {
  const saveText = saveMode === 'album' ? '保存' : '下载'
  return (
    <div className="md-video-layout">
      <div className="md-video-cover">
        <MediaImage
          key={result.cover}
          src={result.directCover}
          fallback={result.cover}
          alt="视频封面"
          decoding="async"
        />
      </div>
      <div className="md-parts">
        <div className="md-parts-heading">
          <h3>{count > 1 ? '选择分 P' : '视频信息'}</h3>
          {count > 1 && (
            <label className="md-check">
              <input
                ref={selectAll}
                type="checkbox"
                checked={all}
                onChange={() => setSelected(all ? new Set() : new Set(available))}
              />
              全选
            </label>
          )}
        </div>
        <div className="md-part-list">
          {result.assets.map((asset) => (
            <label
              key={asset.index}
              className={`md-part${selected.has(asset.index) ? ' is-selected' : ''}`}
            >
              <input
                type="checkbox"
                checked={selected.has(asset.index)}
                onChange={() => toggle(asset.index)}
                aria-label={count > 1 ? `选择 P${asset.index} ${asset.title}` : '选择视频'}
              />
              <span className="md-part-number">{count > 1 ? `P${asset.index}` : <PlayIcon />}</span>
              <span className="md-part-name">
                {asset.title}
                <small>
                  {asset.width && asset.height
                    ? asset.width + ' × ' + asset.height
                    : asset.quality || '下载时自动选画质'}
                </small>
              </span>
              <span className="md-part-time">{mediaDuration(asset.duration)}</span>
            </label>
          ))}
        </div>
        <button
          className="md-primary md-download-video"
          disabled={!selected.size || pending}
          onClick={() => void download([...selected])}
        >
          <DownloadIcon />{' '}
          {pending
            ? '正在准备下载'
            : count > 1
              ? `${saveText}选中分 P${saveMode === 'album' ? '到相册' : ''}（${selected.size}）`
              : saveMode === 'album'
                ? '保存视频到相册'
                : '下载视频'}
        </button>
        <p className="md-quality-note">
          {count > 1 ? '每个分 P 单独保存为 MP4。' : '视频格式：MP4。'}
          {result.notice}
        </p>
        {saveMode === 'album' &&
          result.platform === 'bilibili' &&
          result.assets.some((a) => selected.has(a.index) && (a.duration || 0) > 1200) && (
            <p className="md-quality-note">
              长视频建议选“下载文件”。在 iPhone 上，打开“文件”中的视频，点“共享”→“储存视频”。
            </p>
          )}
      </div>
    </div>
  )
}
