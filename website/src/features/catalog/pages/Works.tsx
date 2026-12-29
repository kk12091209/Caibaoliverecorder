import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowTopRightIcon } from '@radix-ui/react-icons'
import { useWorks } from '../lib/catalog'
import { StudioBuddy } from '../../../shared/ui/studio/StudioBuddy'
import './shelf.css'

export function WorksPage() {
  const works = useWorks()
  const [active, setActive] = useState('caibo-recorder')
  useEffect(() => {
    document.title = '产品 · 菜包宇宙'
  }, [])
  return (
    <section className="shell shelf">
      <div className="shelf-cover" data-response="cover">
        <div>
          <small className="studio-index">CAIBAO / TOOLS</small>
          <h1>全部产品</h1>
        </div>
        <StudioBuddy slug={active} />
      </div>
      <div className="shelf-list">
        {works.map((work, i) => (
          <Link
            key={work.slug}
            className="work-index-row"
            to={'/works/' + work.slug}
            onPointerEnter={(event) => {
              if (event.pointerType !== 'touch') setActive(work.slug)
            }}
            onFocus={() => setActive(work.slug)}
          >
            <em>{String(i + 1).padStart(2, '0')}</em>
            <div>
              <strong>{work.name}</strong>
              <p>{work.tagline}</p>
            </div>
            <small>{work.version || work.category}</small>
            <ArrowTopRightIcon />
          </Link>
        ))}
      </div>
    </section>
  )
}
