import { useEffect, useId, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { DownloadPanel } from '../components/DownloadPanel'
import { ArrowRightIcon, DownloadIcon } from '@radix-ui/react-icons'
import { usePageChoice } from '../../../shared/mobile/back'
import { Showcase } from '../../../shared/ui/Showcase'
import { useWorks } from '../lib/catalog'
import type { PlatformId } from '../data/works'
import { NotFoundPage } from '../../../shared/ui/NotFound'
import './work.css'

export function WorkPage() {
  const works = useWorks()
  const [downloadPlatform, setDownloadPlatform] = usePageChoice<PlatformId | null>('platform', null)
  const [hint, setHint] = useState<PlatformId | null>(null)
  const downloadOptionsId = useId()
  const { slug } = useParams()
  const work = works.find((entry) => entry.slug === slug)

  useEffect(() => {
    if (!work) return
    document.title = `${work.name} · 菜包宇宙`
  }, [work])

  if (!work) return <NotFoundPage />
  const previewFiles = work.downloads.filter((file) => file.platform === (hint ?? downloadPlatform))
  const mainFile = previewFiles.find((file) => file.primary) ?? previewFiles[0]

  return (
    <article className="work-page product-detail">
      <div className="shell crumb">
        <Link to="/works">产品</Link>
        <span>/</span>
        <em>{work.name}</em>
      </div>
      <Showcase slug={work.slug}>
        <small>
          {[work.category, ...work.platforms.map((platform) => platform.label)].join(' · ')}
        </small>
        <h1>{work.name}</h1>
        <p>{work.summary}</p>
        {work.appPath ? (
          <Link to={work.appPath}>
            立即使用 <ArrowRightIcon />
          </Link>
        ) : (
          <Link to="#download">
            <DownloadIcon /> 下载安装包
          </Link>
        )}
      </Showcase>

      {work.highlights.length > 0 && (
        <section className="shell detail-section" aria-labelledby="features-title">
          <div className="detail-section-heading">
            <h2 id="features-title">主要功能</h2>
          </div>
          <div className="detail-features">
            {work.highlights.map((feature) => (
              <div key={feature.index} className="detail-feature" data-response="feature">
                <span>{feature.index}</span>
                <div>
                  <h3>{feature.title}</h3>
                  <p>{feature.body}</p>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {work.steps.length > 0 && (
        <section className="shell detail-section" aria-labelledby="steps-title">
          <div className="detail-section-heading">
            <h2 id="steps-title">使用步骤</h2>
          </div>
          <ol className="detail-steps">
            {work.steps.map((step, index) => (
              <li key={step.title} data-response="step">
                <span>{String(index + 1).padStart(2, '0')}</span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
        </section>
      )}

      {work.notes.length > 0 && (
        <section
          className="shell detail-section detail-notes-section"
          aria-labelledby="notes-title"
        >
          <div className="detail-section-heading">
            <h2 id="notes-title">常见问题</h2>
          </div>
          <div className="detail-notes">
            {work.notes.map((note) => (
              <details key={note.title}>
                <summary>
                  {note.title}
                  <span aria-hidden="true">+</span>
                </summary>
                <p>{note.body}</p>
              </details>
            ))}
          </div>
        </section>
      )}

      {work.appPath ? (
        <section className="shell detail-download" id="use" aria-label="在线使用">
          <Link className="btn btn-primary" to={work.appPath}>
            打开{work.name} <ArrowRightIcon />
          </Link>
        </section>
      ) : (
        <section className="shell detail-download" id="download" aria-labelledby="download-title">
          <div className="detail-section-heading">
            <div className="detail-download-heading">
              <h2 id="download-title">下载{work.name}</h2>
              <div className="detail-platforms" role="group" aria-label="选择下载系统">
                {work.platforms.map((platform) => (
                  <button
                    key={platform.id}
                    type="button"
                    className={downloadPlatform === platform.id ? 'tab is-on' : 'tab'}
                    aria-pressed={downloadPlatform === platform.id}
                    aria-controls={downloadOptionsId}
                    onPointerEnter={(e) => {
                      if (e.pointerType !== 'touch') setHint(platform.id)
                    }}
                    onPointerLeave={() => setHint(null)}
                    onFocus={() => setHint(platform.id)}
                    onBlur={() => setHint(null)}
                    onClick={() => setDownloadPlatform(platform.id)}
                  >
                    {platform.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <p className="platform-hint">
            {mainFile
              ? [mainFile.label, mainFile.format, mainFile.size].filter(Boolean).join(' · ')
              : '选择系统，查看对应的安装包和运行要求。'}
          </p>
          <div id={downloadOptionsId}>
            {downloadPlatform && (
              <DownloadPanel
                key={`${work.slug}-${downloadPlatform}`}
                work={work}
                platform={downloadPlatform}
              />
            )}
          </div>
        </section>
      )}
    </article>
  )
}
