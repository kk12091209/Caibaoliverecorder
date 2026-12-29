import { useEffect, useId, useRef, useState } from 'react'
import { useBackLayer } from '../../shared/mobile/back'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import {
  ArrowRightIcon,
  ArrowTopRightIcon,
  CheckIcon,
  CodeIcon,
  CopyIcon,
  Cross2Icon,
} from '@radix-ui/react-icons'
import { browserPlugins, type BrowserPlugin } from '../../shared/data/browser-plugins'
import { NotFoundPage } from '../../shared/ui/NotFound'
import { Showcase } from '../../shared/ui/Showcase'
import { StudioBuddy } from '../../shared/ui/studio/StudioBuddy'
import { matchesPluginSource } from './plugin-source'
import './browser-plugins.css'

const collectionPath = '/works/browser-plugins'
const pluginPath = (plugin: BrowserPlugin) => `${collectionPath}/${plugin.slug}`
const notices: Record<string, string> = {
  'caibao-live-translator':
    '适用于桌面浏览器的 B 站直播间。需自备有语音识别权限和可用额度的 ElevenLabs API Key。直播音频会发送给 ElevenLabs 识别。若需共享，请只选直播标签页，避免发送其他系统声音。',
  'bili-comment-blindbox':
    '适用于 B 站网页，直播自动跟车需浏览器支持 Web Locks。使用本站调整版，请点「查看源码」复制到脚本管理器。',
}
const noticeId = (plugin: BrowserPlugin) =>
  notices[plugin.slug] ? `${plugin.slug}-notice` : undefined

function InstallNotice({ plugin }: { plugin: BrowserPlugin }) {
  const id = noticeId(plugin)
  if (!id) return null
  return (
    <p className="plugin-install-notice" id={id}>
      {notices[plugin.slug]}
    </p>
  )
}

function PluginMark({ slug }: { slug: string }) {
  if (slug === 'caibao-live-translator')
    return (
      <span className="plugin-mark" aria-hidden="true">
        <svg
          viewBox="0 0 40 40"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M10 6h20q6 0 6 6v12q0 6-6 6H19l-9 6v-6q-6 0-6-6V12q0-6 6-6Z" />
          <path d="M11 17v3m6-7v11m6-9v7m6-5v3" />
        </svg>
      </span>
    )
  return (
    <span className="plugin-mark" aria-hidden="true">
      <svg viewBox="0 0 40 40" fill="none">
        <path
          d="M20 4 33 9v12c0 9-13 15-13 15S7 30 7 21V9L20 4Z"
          stroke="currentColor"
          strokeWidth="2"
        />
        <path
          d="m13 20 5 5 10-12"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  )
}

export function BrowserPluginsPage() {
  useEffect(() => {
    document.title = '浏览器插件合集 · 菜包宇宙'
  }, [])
  return (
    <article className="plugin-page">
      <div className="shell crumb">
        <Link to="/works">产品</Link>
        <span>/</span>
        <em>浏览器插件合集</em>
      </div>
      <Showcase slug="browser-plugins">
        <small>浏览器扩展 · 用户脚本</small>
        <h1>浏览器插件合集</h1>
        <p>安装前，请先添加 Tampermonkey 等脚本管理器。</p>
      </Showcase>
      <section className="shell plugin-list" id="plugins" aria-labelledby="plugin-list-title">
        <div className="plugin-list-heading">
          <h2 id="plugin-list-title">全部插件</h2>
          <span>{browserPlugins.length} 款</span>
        </div>
        {browserPlugins.map((plugin) => (
          <article className="plugin-card" key={plugin.slug} data-response="plugin">
            <Link className="plugin-card-main" to={pluginPath(plugin)}>
              <PluginMark slug={plugin.slug} />
              <div>
                <p className="plugin-meta">
                  用户脚本{' '}
                  <span>
                    v{plugin.version} · {plugin.edition}
                  </span>
                </p>
                <h3>{plugin.name}</h3>
                <p className="plugin-summary">{plugin.summary}</p>
                <div className="plugin-tags">
                  {plugin.tags.map((tag) => (
                    <span key={tag}>{tag}</span>
                  ))}
                </div>
              </div>
              <ArrowRightIcon className="plugin-card-arrow" />
            </Link>
            <div className="plugin-card-actions">
              <InstallNotice plugin={plugin} />
              <Link to={pluginPath(plugin)} className="plugin-text-link">
                了解插件 <ArrowRightIcon />
              </Link>
              <a
                href={plugin.install || plugin.homepage}
                aria-describedby={noticeId(plugin)}
                target="_blank"
                rel="noreferrer"
                className={plugin.install ? 'plugin-text-link btn-primary' : 'plugin-text-link'}
              >
                {plugin.install ? '安装用户脚本' : '原版主页'} <ArrowTopRightIcon />
              </a>
              <Link
                to={`${pluginPath(plugin)}#source`}
                data-script={plugin.source.split('/').at(-1)}
                className={plugin.install ? 'plugin-source-link' : 'plugin-source-link btn-primary'}
                aria-describedby={noticeId(plugin)}
              >
                <CodeIcon /> 查看源码
              </Link>
            </div>
          </article>
        ))}
      </section>
    </article>
  )
}

export function BrowserPluginPage() {
  const { pluginSlug } = useParams()
  const plugin = browserPlugins.find((item) => item.slug === pluginSlug)
  const location = useLocation()
  const navigate = useNavigate()
  const sourceLink = location.hash === '#source'
  const [sourceOpen, setSourceOpen] = useState(sourceLink)
  useBackLayer(plugin && sourceOpen && !sourceLink ? 1 : 0, closeSource, 30)
  useEffect(() => {
    if (plugin) document.title = `${plugin.name} · 浏览器插件合集 · 菜包宇宙`
  }, [plugin])
  useEffect(() => {
    // Consume the link before adding an overlay entry. Going back should land
    // on the plugin details, without immediately opening the source again.
    if (!plugin || !sourceLink) return
    setSourceOpen(true)
    void navigate(
      { pathname: location.pathname, search: location.search },
      { replace: true, state: location.state },
    )
  }, [plugin, sourceLink, location.pathname, location.search, location.state, navigate])
  function closeSource() {
    setSourceOpen(false)
  }
  if (!plugin) return <NotFoundPage />
  return (
    <article className="plugin-page">
      <div className="shell crumb">
        <Link to="/works">产品</Link>
        <span>/</span>
        <Link to={collectionPath}>浏览器插件合集</Link>
        <span>/</span>
        <em>{plugin.name}</em>
      </div>
      <header className="shell plugin-detail-intro" data-response="plugin">
        <StudioBuddy slug="browser-plugins" />
        <PluginMark slug={plugin.slug} />
        <p className="plugin-meta">
          用户脚本{' '}
          <span>
            v{plugin.version} · {plugin.edition}
          </span>
        </p>
        <h1>{plugin.name}</h1>
        <p className="plugin-tagline">{plugin.summary}</p>
        <div className="plugin-tags">
          {plugin.tags.map((tag) => (
            <span key={tag}>{tag}</span>
          ))}
        </div>
        <div className="plugin-primary-actions">
          <InstallNotice plugin={plugin} />
          <a
            className={plugin.install ? 'btn btn-primary' : 'btn'}
            href={plugin.install || plugin.homepage}
            aria-describedby={noticeId(plugin)}
            target="_blank"
            rel="noreferrer"
          >
            {plugin.install ? '安装用户脚本' : '前往原版主页'} <ArrowTopRightIcon />
          </a>
          <button
            type="button"
            className={plugin.install ? 'btn' : 'btn btn-primary'}
            aria-describedby={noticeId(plugin)}
            onClick={() => setSourceOpen(true)}
            data-script={plugin.source.split('/').at(-1)}
          >
            <CodeIcon /> 查看源码
          </button>
        </div>
      </header>
      <section className="shell plugin-features" aria-label="插件功能">
        {plugin.features.map((feature, index) => (
          <div key={feature.title} data-response="feature">
            <span className="plugin-eyebrow">0{index + 1}</span>
            <h2>{feature.title}</h2>
            <p>{feature.body}</p>
          </div>
        ))}
      </section>
      <section className="shell plugin-setup">
        <div>
          <p className="plugin-eyebrow">GET STARTED</p>
          <h2>选择适合你的方式</h2>
          <p className="plugin-summary">{plugin.setupSummary}</p>
          <p className="plugin-summary">
            两款插件自动发送弹幕都需要浏览器支持 Web Locks
            和本地存储。同一浏览器内，同账号在同一直播间只能由一个标签页自动发送，跨直播间也需至少间隔
            5 秒。
          </p>
        </div>
        <ol>
          {plugin.steps.map((step) => (
            <li key={step.title}>
              <strong>{step.title}</strong>
              <p>{step.body}</p>
            </li>
          ))}
        </ol>
      </section>
      {sourceOpen && <PluginSource key={plugin.slug} plugin={plugin} close={closeSource} />}
    </article>
  )
}

function PluginSource({ plugin, close }: { plugin: BrowserPlugin; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const press = useRef<{ x: number; y: number; pointerId: number } | null>(null)
  const title = useId()
  const [source, setSource] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle')
  useEffect(() => {
    const element = dialog.current!,
      previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    element.showModal()
    return () => {
      element.close()
      document.body.style.overflow = previous
    }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    void (async () => {
      try {
        const response = await fetch(plugin.source, {
          signal: controller.signal,
          cache: 'no-cache',
        })
        if (!response.ok) throw new Error('源码暂时无法加载。')
        const text = await response.text()
        if (!matchesPluginSource(text, plugin))
          throw new Error('源码不完整或与当前版本不一致，请重新加载。')
        if (!controller.signal.aborted) setSource(text)
      } catch (problem) {
        if (!controller.signal.aborted) setError((problem as Error).message)
      }
    })()
    return () => controller.abort()
  }, [plugin, attempt])
  async function copy() {
    if (!source || copyState === 'copying') return
    setCopyState('copying')
    try {
      await navigator.clipboard.writeText(source)
      setCopyState('copied')
    } catch {
      editor.current?.focus()
      editor.current?.select()
      setCopyState('manual')
    }
  }
  function outside(x: number, y: number) {
    const bounds = dialog.current!.getBoundingClientRect()
    return x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom
  }
  return (
    <dialog
      className="plugin-source-dialog"
      ref={dialog}
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onPointerDown={(event) => {
        press.current =
          event.target === dialog.current &&
          event.button === 0 &&
          outside(event.clientX, event.clientY)
            ? { x: event.clientX, y: event.clientY, pointerId: event.pointerId }
            : null
      }}
      onPointerUp={(event) => {
        const start = press.current
        press.current = null
        if (
          start &&
          start.pointerId === event.pointerId &&
          event.target === dialog.current &&
          outside(event.clientX, event.clientY) &&
          Math.hypot(start.x - event.clientX, start.y - event.clientY) < 8
        )
          close()
      }}
      onPointerCancel={() => {
        press.current = null
      }}
    >
      <header>
        <div>
          <p className="plugin-eyebrow">完整用户脚本 · v{plugin.version}</p>
          <h2 id={title}>{plugin.name}</h2>
        </div>
        <button type="button" className="plugin-close" onClick={close} aria-label="关闭源码">
          <Cross2Icon />
        </button>
      </header>
      <div className="plugin-source-toolbar">
        <span>{plugin.source.split('/').at(-1)}</span>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!source || copyState === 'copying'}
          onClick={() => void copy()}
        >
          {copyState === 'copied' ? <CheckIcon /> : <CopyIcon />}
          {copyState === 'copied' ? '已复制' : copyState === 'copying' ? '正在复制…' : '复制代码'}
        </button>
      </div>
      {error ? (
        <div className="plugin-source-message" role="alert">
          <p>{error}</p>
          <button type="button" className="btn" onClick={() => setAttempt((value) => value + 1)}>
            重新加载
          </button>
        </div>
      ) : source ? (
        <textarea
          ref={editor}
          className="plugin-source-code"
          data-no-back=""
          aria-label="插件完整源码"
          value={source}
          readOnly
          spellCheck={false}
          wrap="off"
        />
      ) : (
        <p className="plugin-source-message" role="status">
          正在加载源码…
        </p>
      )}
      <footer>
        <span role="status">
          {copyState === 'manual'
            ? '源码已选中，请手动复制。'
            : copyState === 'copied'
              ? '完整源码已复制，可粘贴到脚本管理器。'
              : source
                ? `${source.split('\n').length.toLocaleString()} 行 · 仅展示，不在本站执行`
                : ''}
        </span>
        <button type="button" className="btn" onClick={close}>
          关闭
        </button>
      </footer>
    </dialog>
  )
}
