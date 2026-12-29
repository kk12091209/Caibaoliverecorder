import { matchTool, type ToolSlug } from '../shared/data/products'
import { restorePage } from '../shared/mobile/back'
import { pageCommitted } from '../shared/mobile/swipe'
import { lazy, Suspense, useLayoutEffect } from 'react'
import { ArrowTopRightIcon, GitHubLogoIcon, StarIcon } from '@radix-ui/react-icons'
import { Link, useLocation } from 'react-router-dom'
import { studio } from '../shared/data/studio'
import { usePaperLight } from '../shared/ui/studio/usePaperLight'

const FitnessPage = lazy(() => import('../features/fitness/Fitness'))
const CatalogApp = lazy(() => import('./CatalogApp'))
const TeleprompterPage = lazy(() =>
  import('../features/teleprompter/Teleprompter').then((module) => ({
    default: module.TeleprompterPage,
  })),
)
const MediaDownloaderPage = lazy(() =>
  import('../features/downloader/MediaDownloader').then((module) => ({
    default: module.MediaDownloaderPage,
  })),
)
const tools = {
  'media-downloader': MediaDownloaderPage,
  teleprompter: TeleprompterPage,
  fitness: FitnessPage,
} satisfies Record<ToolSlug, React.ComponentType>

export function App() {
  return (
    <>
      <PageContent />
      <footer className="footer">
        <nav aria-label="页脚导航">
          <span className="footer-credit">
            <Link to="/" className="footer-home" aria-label="菜包宇宙，回到首页">
              <StarIcon aria-hidden="true" />© {studio.name}
            </Link>
            <span aria-hidden="true">·</span>
            <Link to="/about">{studio.author}</Link>
          </span>
          <span className="footer-support">
            <span>技术支持</span>
            <a
              href={studio.bilibili}
              target="_blank"
              rel="noopener noreferrer"
              title={studio.support + '的 B 站主页'}
              aria-label={studio.support + '的 B 站主页（新窗口打开）'}
            >
              {studio.support}
              <ArrowTopRightIcon aria-hidden="true" />
            </a>
            <a
              className="footer-github"
              href={studio.github}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="GitHub（新窗口打开）"
            >
              <GitHubLogoIcon aria-hidden="true" />
              GitHub
            </a>
          </span>
        </nav>
      </footer>
    </>
  )
}

function PageContent() {
  const location = useLocation()
  usePaperLight(location.pathname)
  const tool = matchTool(location.pathname)

  useLayoutEffect(() => {
    pageCommitted()
  }, [location.key])
  useLayoutEffect(() => {
    if (tool && !restorePage(location)) window.scrollTo({ top: 0, behavior: 'instant' })
  }, [tool, location.pathname, location.hash])

  if (tool) {
    const Page = tools[tool.slug]
    return (
      <Suspense
        fallback={
          <p role="status" style={{ padding: 32 }}>
            正在打开{tool.name}…
          </p>
        }
      >
        <Page key={tool.slug === 'fitness' ? location.hash : undefined} />
      </Suspense>
    )
  }

  return (
    <Suspense
      fallback={
        <p role="status" style={{ padding: 32 }}>
          正在打开菜包宇宙…
        </p>
      }
    >
      <CatalogApp />
    </Suspense>
  )
}
