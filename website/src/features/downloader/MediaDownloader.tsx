import { useRef } from 'react'
import { useBackLayer } from '../../shared/mobile/back'
import { ToolHeader } from '../../shared/ui/ToolHeader'
import { StudioBuddy } from '../../shared/ui/studio/StudioBuddy'
import { useMediaDownloader } from './useMediaDownloader'
import { DownloadResult } from './DownloadResult'
import { DownloadForm } from './DownloadForm'
import { DownloadFeedback } from './DownloadFeedback'
import { TransferStatus } from './TransferStatus'
import { DownloadHistory } from './DownloadHistory'
import { GalleryPreview } from './GalleryPreview'
import { AlbumSaveDialog } from './AlbumSaveDialog'
import './media-downloader.css'
import './download-workspace.css'

export function MediaDownloaderPage() {
  const { form, feedback, media, transfers, history, lightbox, album, setAlbum, dismissResult } =
    useMediaDownloader()
  const field = useRef<HTMLTextAreaElement>(null)
  function returnToForm() {
    dismissResult()
    field.current?.form?.scrollIntoView({ block: 'start' })
  }
  useBackLayer(media ? 1 : 0, returnToForm, 10)
  useBackLayer(lightbox.preview === null ? 0 : 1, lightbox.closeImage, 20)
  useBackLayer(album ? 1 : 0, () => setAlbum(null), 30)
  return (
    <div className="md-app media-downloader">
      <ToolHeader info="/works/media-downloader" />
      <main className="md-main">
        <div className="md-heading studio-heading" data-response="download">
          <div>
            <small className="studio-index">01 / DOWNLOAD</small>
            <h1>
              菜包<span>下载助手</span>
            </h1>
            <p>支持抖音、B 站和小红书的视频与图文</p>
          </div>
          <StudioBuddy slug="media-downloader" />
        </div>

        <DownloadForm field={field} {...form} />
        <DownloadFeedback {...feedback} />
        {media && <DownloadResult {...media} />}
        <TransferStatus {...transfers} />
        <DownloadHistory {...history} />
      </main>
      <GalleryPreview {...lightbox} />
      {album && (
        <AlbumSaveDialog
          job={album}
          onClose={() => setAlbum(null)}
          onRetryFailed={(_, job) => void transfers.retryFailed(job, 'album')}
        />
      )}
    </div>
  )
}
