import { useEffect, useId, useRef } from 'react'
import { ReloadIcon } from '@radix-ui/react-icons'
import {
  livePhotoHint,
  usesLivePhotoGuide,
  type GallerySettings,
  type MediaAsset,
  type MediaResult,
} from './lib/media-downloader'
import './gallery-options.css'

const liveModes = [
  ['video', 'MP4 视频'],
  ['photo', '高清照片'],
  ['both', '两者都要'],
  ['pvt', 'iPhone 实况'],
  ['pair', 'JPG + MOV'],
] as const

const primaryModes = [
  ['photo', '静态照片'],
  ['video', 'MP4 视频'],
  ['pvt', 'iPhone 实况'],
] as const
const extraModes = [
  ['both', '照片和视频'],
  ['pair', 'JPG + MOV'],
] as const

export function LivePhotoGuide() {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    ref.current?.scrollIntoView({ block: 'nearest' })
  }, [])
  return (
    <section ref={ref} className="md-live-guide" aria-label="实况保存指引" role="status">
      <strong>ZIP 下载后，怎样存入 iPhone 相册？</strong>
      <ol>
        <li>在“文件”里找到下载的 ZIP，轻点解压，进入解压出的文件夹。</li>
        <li>
          保留同一文件夹里的 <b>保存说明.jpg</b>，打开名称带“_实况”的文件。
        </li>
        <li>
          轻点画面，点顶部文件名旁的箭头，选<b>「保存到“照片”」</b>
          。多张请逐张保存，到“照片”里长按确认。
        </li>
      </ol>
      <p>
        找不到这个选项？先关闭预览，确认同一文件夹里有一张普通 JPG（保存说明.jpg
        就可以），再从该文件夹打开实况。请勿使用分享菜单里的「保存图像」。
      </p>
    </section>
  )
}

const formats = {
  auto: ['自动', '静图存为 JPG 或 PNG，保留 GIF 和动态 WebP 原件。'],
  original: ['保留原件', '保留来源图片的格式，部分设备可能无法直接打开。'],
  gif: ['动图转 GIF', '动态 WebP 转为 GIF，原有 GIF 保持不变。静图存为 JPG 或 PNG。'],
  mp4: ['动图转 MP4', 'GIF 和动态 WebP 转为无声视频。静图存为 JPG 或 PNG。'],
}

function gallerySelection(assets: MediaAsset[], selected: Set<number>, settings: GallerySettings) {
  const chosen = assets.filter((asset) => selected.has(asset.index))
  const live = chosen.filter((asset) => asset.type === 'livePhoto').length
  const images = chosen.length - live
  const photos = settings.liveMode === 'video' ? 0 : live
  const videos = settings.liveMode === 'photo' ? 0 : live
  const unavailable = chosen.length !== selected.size || chosen.some((asset) => asset.unavailable)
  const needsPhoto = settings.liveMode !== 'video' && chosen.some((asset) => asset.photoUnavailable)
  const stills = chosen.filter((asset) => asset.motionStatus && !asset.unavailable)
  let error = ''
  if (unavailable) error = '请取消选择暂不可用的项目'
  else if (needsPhoto) error = '部分实况缺少照片，请选 MP4 视频或取消勾选这些项目'
  else if (
    (settings.liveMode === 'pvt' || settings.liveMode === 'pair') &&
    chosen.some((asset) => asset.type === 'livePhoto' && (asset.duration || 0) > 15)
  )
    error = '有动态片段超过 15 秒，请改选 MP4 视频或取消勾选该项'
  else if (photos + images + videos > 500) error = '每次最多保存 500 个文件，请分批选择'
  const blocked = Boolean(error) || (stills.length > 0 && !settings.acceptStill)
  return { images, photos, videos, error, stills, blocked }
}

export function galleryBlocked(
  assets: MediaAsset[],
  selected: Set<number>,
  settings: GallerySettings,
) {
  return gallerySelection(assets, selected, settings).blocked
}

function estimate(
  { photos, images, videos, error }: ReturnType<typeof gallerySelection>,
  settings: GallerySettings,
) {
  if (error) return error
  if (settings.liveMode === 'pvt' && photos)
    return `下载 ZIP，含 ${photos} 张实况${images ? '和 ' + images + ' 个其他文件' : ''}`
  if (settings.liveMode === 'pair' && photos)
    return `预计 ${photos} 对 JPG 和 MOV${images ? '，另含 ' + images + ' 个文件' : ''}，打包为 ZIP`
  // Animated images can only be identified once the source files have arrived.
  const converting = settings.imageFormat === 'mp4' && images > 0
  const pictures = converting ? photos : images + photos
  const outputs = [
    pictures && `${pictures} 张${converting || !images ? '照片' : '图片'}`,
    videos && `${videos} 个视频`,
  ]
    .filter(Boolean)
    .join('、')
  if (converting)
    return `预计 ${images + photos + videos} 个文件${outputs ? `，其中实况含 ${outputs}` : ''}。仅动图转 MP4。`
  return '预计 ' + outputs
}

type GalleryOptionsProps = {
  assets: MediaAsset[]
  selected: Set<number>
  settings: GallerySettings
  onChange: (settings: GallerySettings) => void
  checking: boolean
  onRecheck: () => void
  platform: MediaResult['platform'] | undefined
  hasDouyinMusic?: boolean
  album: boolean
  disabled: boolean
}

export function GalleryOptions({
  assets,
  selected,
  settings,
  onChange,
  checking,
  onRecheck,
  platform,
  hasDouyinMusic,
  album,
  disabled,
}: GalleryOptionsProps) {
  const id = useId()
  const guided = usesLivePhotoGuide(platform)
  const pairing = settings.liveMode === 'pair' || settings.liveMode === 'pvt'
  const hasLive = assets.some((asset) => asset.type === 'livePhoto')
  const modeOption = ([value, label]: readonly [GallerySettings['liveMode'], string]) => (
    <label key={value}>
      <input
        className="md-sr"
        type="radio"
        name={id}
        value={value}
        checked={settings.liveMode === value}
        disabled={disabled}
        onChange={() => onChange({ ...settings, liveMode: value })}
      />
      <span>{label}</span>
    </label>
  )
  const activeExtra = extraModes.find(([value]) => settings.liveMode === value)
  const hasImages = assets.some(
    (asset) =>
      !asset.unavailable &&
      (asset.type === 'image' ||
        (asset.type === 'livePhoto' &&
          !asset.photoUnavailable &&
          !pairing &&
          settings.liveMode !== 'video')),
  )
  const selection = gallerySelection(assets, selected, settings)
  const stillIndices = selection.stills
    .slice(0, 3)
    .map((asset) => asset.index)
    .join('、')
  const issues = assets.filter(
    (asset) => asset.motionStatus || asset.unavailable || asset.photoUnavailable,
  )
  return (
    <section className="md-gallery-options" aria-label="图集保存选项">
      {hasLive && (
        <>
          <div className="md-live-options">
            <strong id={id}>实况保存为</strong>
            <div
              className={
                guided
                  ? 'md-live-choices md-douyin-choices'
                  : album
                    ? 'md-live-choices'
                    : 'md-live-choices md-pair-choices'
              }
              role="radiogroup"
              aria-labelledby={id}
            >
              {guided
                ? primaryModes.map(modeOption)
                : liveModes.filter(([value]) => !album || value !== 'pair').map(modeOption)}
            </div>
            {guided && (
              <details className="md-image-options">
                <summary>更多格式{activeExtra && ' · ' + activeExtra[1]}</summary>
                <div className="md-live-choices md-extra-choices">
                  {extraModes.filter(([value]) => !album || value !== 'pair').map(modeOption)}
                </div>
              </details>
            )}
          </div>
          {selected.size > 0 && !selection.photos && !selection.videos ? (
            <p>当前未选实况，以上选项只对实况生效。</p>
          ) : settings.liveMode === 'pvt' ? (
            <p>
              ZIP 内含实况和“保存说明.jpg”。点击保存文件后，下方会显示如何在 iPhone
              上解压并导入“照片”。
            </p>
          ) : settings.liveMode === 'pair' ? (
            <p>每张实况导出同名 JPG 和 MOV，供配对工具导入。在 iPhone 上请选“iPhone 实况”。</p>
          ) : guided ? (
            <p>{livePhotoHint(platform, settings.liveMode, hasDouyinMusic)}</p>
          ) : (
            <p>
              {settings.liveMode === 'both' && '照片和视频分开保存。'}
              {album
                ? '直接保存为普通文件。想保留实况，请选“iPhone 实况”。'
                : settings.liveMode === 'photo'
                  ? '只保存照片，不包含动态片段。'
                  : '视频有无声音取决于原片。'}
              {album && settings.liveMode !== 'photo' && '视频有无声音取决于原片。'}
            </p>
          )}
        </>
      )}
      {hasImages && (
        <details className="md-image-options">
          <summary>
            {pairing && hasLive && (!selected.size || selection.photos)
              ? '其他图片格式'
              : '图片格式'}{' '}
            · {formats[settings.imageFormat][0]}
          </summary>
          <label>
            <select
              aria-label="选择图片格式"
              value={settings.imageFormat}
              disabled={disabled}
              onChange={(event) =>
                onChange({
                  ...settings,
                  imageFormat: event.target.value as GallerySettings['imageFormat'],
                })
              }
            >
              {Object.entries(formats).map(([value, [label]]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            {formats[settings.imageFormat][1]}
          </label>
          {album && !(pairing && selection.photos) && settings.imageFormat !== 'mp4' && (
            <p>如果相册无法播放动图，可选择“动图转 MP4”。</p>
          )}
        </details>
      )}
      {selected.size > 0 && (
        <p className="md-gallery-estimate" role="status">
          已选 {selected.size} 项 · {estimate(selection, settings)}
        </p>
      )}
      {(issues.length > 0 || checking) && (
        <div className="md-gallery-issues">
          <span role="status">
            {checking
              ? '正在重新查找原图和动态片段…'
              : issues.length === 1 && issues[0].issue
                ? `第 ${issues[0].index} 项 · ${issues[0].issue}`
                : `${issues.length} 项尚未取得原图或确认动态片段。`}
          </span>
          <button type="button" disabled={disabled || checking} onClick={onRecheck}>
            <ReloadIcon aria-hidden /> {checking ? '检查中…' : '重新检查'}
          </button>
          {selection.stills.length > 0 && (
            <label>
              <input
                type="checkbox"
                checked={settings.acceptStill}
                disabled={disabled}
                onChange={(event) => onChange({ ...settings, acceptStill: event.target.checked })}
              />
              我同意第 {stillIndices}{' '}
              {selection.stills.length > 3 && `等 ${selection.stills.length} `}项只保存静图
            </label>
          )}
        </div>
      )}
    </section>
  )
}
