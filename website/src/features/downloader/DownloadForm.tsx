import { useState, type RefObject } from 'react'
import {
  ArrowRightIcon,
  ClipboardIcon,
  Cross2Icon,
  DownloadIcon,
  EyeOpenIcon,
  ImageIcon,
  ReloadIcon,
  VideoIcon,
} from '@radix-ui/react-icons'
import { LinkQueue } from './LinkQueue'
import { parseLinks } from './lib/link-queue'
import { platformHint } from './lib/share-platforms'
import type { DownloadView } from './useMediaDownloader'

const samples = [
  { label: '抖音视频', url: 'https://v.douyin.com/_xfRDKoFxNg/' },
  { label: '抖音图文', url: 'https://v.douyin.com/e-pVafFMxgs/' },
  { label: '抖音实况', url: 'https://v.douyin.com/ERT3rHkXMHY/' },
  { label: 'B 站视频', url: 'https://b23.tv/FQ9fWMm' },
  { label: 'B 站分 P', url: 'https://www.bilibili.com/video/BV12mpG6MEDL/?p=2' },
]

type FormProps = DownloadView['form'] & { field: RefObject<HTMLTextAreaElement | null> }
export function DownloadForm({
  field,
  input,
  setInput,
  setError,
  appleMobile,
  showZip,
  saveMode,
  setSaveMode,
  preparingFile,
  busy,
  pending,
  checking,
  resolve,
  runLink,
  cancelResolve,
  setMultiple,
  result,
  matchesResult,
  count,
}: FormProps) {
  const [pasteHint, setPasteHint] = useState('')
  const links = parseLinks(input)
  const queued = links.length > 1
  const biliGallery = result?.platform === 'bilibili' && result.kind === 'images'
  const platform = queued
    ? ''
    : matchesResult && biliGallery
      ? 'B 站动态'
      : platformHint(links[0] || input)
  const selectionLabel =
    matchesResult && result?.kind === 'images'
      ? '选择图片'
      : matchesResult && count > 1
        ? '选择分 P'
        : ''
  function submit() {
    if (busy || pending) return
    if (queued) {
      field.current?.form?.querySelector<HTMLButtonElement>('[data-queue-start]')?.click()
      return
    }
    if (selectionLabel) {
      if (result?.kind === 'images') setMultiple(true)
      document.querySelector('.md-result')?.scrollIntoView({ block: 'start' })
    } else void resolve(input, true)
  }
  function edit(text: string) {
    setPasteHint('')
    setError('')
    setInput(text)
  }
  async function paste() {
    const before = input
    try {
      const text = await navigator.clipboard.readText()
      if (field.current?.value !== before) return
      if (!text.trim()) setPasteHint('剪贴板里没有文字，请手动粘贴。')
      else if (text.length > 12000) setPasteHint('文字太长，请只粘贴链接。')
      else edit(text)
    } catch {
      setPasteHint('无法读取剪贴板，请手动粘贴。')
    }
    field.current?.focus()
  }

  return (
    <>
      <form
        className="md-form"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <div className="md-field-head">
          <label htmlFor="media-link">分享链接</label>
          {platform && (
            <span role="status">
              {platform === '抖音' ? '♫' : platform === 'B 站' ? <VideoIcon /> : <ImageIcon />}
              {platform}
            </span>
          )}
          <button type="button" data-explain="paste" onClick={paste}>
            <ClipboardIcon />
            {input ? '粘贴并替换' : '粘贴'}
          </button>
          {input && (
            <button
              type="button"
              onClick={() => {
                edit('')
                field.current?.focus()
              }}
            >
              <Cross2Icon />
              清空
            </button>
          )}
        </div>
        <textarea
          ref={field}
          id="media-link"
          value={input}
          onChange={(event) => edit(event.target.value)}
          placeholder="粘贴分享文字或多条链接，每行一条"
          rows={2}
          maxLength={12000}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
              event.preventDefault()
              submit()
            }
          }}
        />
        {pasteHint && (
          <p role="status" className="md-paste-hint">
            {pasteHint}
          </p>
        )}
        {appleMobile && showZip && (
          <div className="md-save-mode">
            <strong>本次保存文件（ZIP）</strong>
            <small>iPhone 实况需要先解压，再从“文件”导入“照片”。</small>
          </div>
        )}
        {appleMobile && !showZip && (
          <fieldset className="md-save-mode">
            <legend>保存方式</legend>
            <label>
              <input
                type="radio"
                name="save-mode"
                disabled={busy || pending}
                checked={saveMode === 'file'}
                onChange={() => setSaveMode('file')}
              />
              下载文件
            </label>
            <label>
              <input
                type="radio"
                name="save-mode"
                disabled={busy || pending}
                checked={saveMode === 'album'}
                onChange={() => setSaveMode('album')}
              />
              保存到相册
            </label>
            {saveMode === 'album' && <small>请在 Safari 的系统分享菜单中储存。</small>}
          </fieldset>
        )}
        {queued ? (
          <LinkQueue
            key={input}
            input={input}
            busy={busy || pending || checking}
            album={saveMode === 'album'}
            run={runLink}
          />
        ) : (
          <div className="md-input-foot">
            {!busy && !pending && (
              <div className="md-intent" aria-hidden="true">
                <span>Ctrl / ⌘ + Enter 提交</span>
                <span>粘贴分享文字，链接会自动识别</span>
                <span>点击后读取剪贴板中的文字</span>
                <span>先查看内容，再选择要保存的项目</span>
                <span>
                  {selectionLabel ? '前往下方选择要保存的内容' : '提交链接，开始准备文件'}
                </span>
              </div>
            )}
            {busy ? (
              <button type="button" onClick={cancelResolve}>
                {preparingFile ? '停止等待' : '取消解析'}
              </button>
            ) : (
              <button
                type="button"
                data-explain="preview"
                disabled={pending}
                onClick={() => void resolve()}
              >
                <EyeOpenIcon /> 预览内容
              </button>
            )}
            <button type="submit" className="md-primary md-parse" disabled={busy || pending}>
              {busy || pending ? (
                <>
                  <ReloadIcon className="md-spin" />{' '}
                  {preparingFile || pending ? '正在准备下载…' : '正在解析…'}
                </>
              ) : (
                <>
                  <DownloadIcon />{' '}
                  {selectionLabel || (saveMode === 'album' ? '保存到相册' : '立即下载')}
                </>
              )}
            </button>
          </div>
        )}
      </form>
      <details className="md-examples">
        <summary>试试示例</summary>
        <div className="md-samples">
          {samples.map((sample) => (
            <button
              key={sample.label}
              disabled={busy || pending}
              onClick={(e) => {
                e.currentTarget.closest('details')?.removeAttribute('open')
                setPasteHint('')
                void resolve(sample.url)
              }}
            >
              {sample.label}
              <ArrowRightIcon />
            </button>
          ))}
        </div>
      </details>
    </>
  )
}
