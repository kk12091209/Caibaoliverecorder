import { useState, type ReactNode } from 'react'
import { StudioBuddy } from './studio/StudioBuddy'
import './showcase.css'

function ClipPreview() {
  const [start, setStart] = useState(18)
  const [preview, setPreview] = useState<number | null>(null)
  const sample = preview ?? start
  return (
    <div className="clip-demo" data-no-back="" data-response="clip">
      <span>{preview === null ? '拖动试试选段' : '预览选段'}</span>
      <output>
        00:{String(sample).padStart(2, '0')} –{' '}
        {sample === 45 ? '01:00' : `00:${String(sample + 15).padStart(2, '0')}`}
      </output>
      <span className="clip-track" data-previewing={preview !== null || undefined}>
        {Array.from({ length: 60 }, (_, i) => (
          <i
            key={i}
            className={i >= sample && i < sample + 15 ? 'in-clip' : ''}
            style={{ height: `${16 + Math.abs(Math.sin(i * 1.8) * Math.cos(i / 5)) * 80}%` }}
          />
        ))}
        <input
          type="range"
          min={0}
          max={45}
          value={start}
          aria-label="示意选段的起点"
          aria-valuetext={`第 ${start} 秒到第 ${start + 15} 秒`}
          onPointerMove={(event) => {
            if (event.pointerType === 'touch' || event.buttons !== 0) return
            const bounds = event.currentTarget.getBoundingClientRect()
            setPreview(
              Math.min(
                45,
                Math.max(0, Math.round(((event.clientX - bounds.left) / bounds.width) * 60 - 7.5)),
              ),
            )
          }}
          onPointerLeave={() => setPreview(null)}
          onPointerDown={() => setPreview(null)}
          onPointerCancel={() => setPreview(null)}
          onKeyDown={() => setPreview(null)}
          onChange={(event) => {
            setPreview(null)
            setStart(event.target.valueAsNumber)
          }}
        />
      </span>
    </div>
  )
}

export function Showcase({ slug, children }: { slug: string; children: ReactNode }) {
  return (
    <header className="shell showcase" data-response="showcase">
      <div className="showcase-copy">{children}</div>
      <div className="showcase-art">
        <StudioBuddy slug={slug} />
        {slug === 'caibo-recorder' && <ClipPreview />}
      </div>
    </header>
  )
}
