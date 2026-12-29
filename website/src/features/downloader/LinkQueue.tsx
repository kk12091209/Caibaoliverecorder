import { useLayoutEffect, useRef, useState } from 'react'
import {
  bilibiliDynamicId,
  parseLinks,
  runLinks,
  type QueueStatus,
  type RunLink,
} from './lib/link-queue'
import './link-queue.css'

type Props = {
  input: string
  busy: boolean
  album: boolean
  run: RunLink
}
const labels = {
  running: '处理中',
  sent: '已请求',
  select: '已解析',
  failed: '失败',
  cancelled: '已取消',
}

function linkLabel(link: string) {
  const url = new URL(link)
  const id = url.pathname.split('/').filter(Boolean).at(-1) || url.hostname
  if (url.hostname.endsWith('douyin.com')) return '抖音 · ' + id
  if (url.hostname.endsWith('bilibili.com') || url.hostname === 'b23.tv') {
    const dynamic = bilibiliDynamicId(url)
    if (dynamic) return 'B 站动态 · ' + dynamic
    const part = url.searchParams.get('p')
    return 'B 站 · ' + id + (part && /^\d+$/.test(part) ? ' · P' + part : '')
  }
  return '小红书 · ' + id
}

export function LinkQueue({ input, busy, album, run }: Props) {
  const links = parseLinks(input)
  const [statuses, setStatuses] = useState<Record<string, QueueStatus>>({})
  const [canPause, setCanPause] = useState(false)
  const active = useRef<AbortController | null>(null)
  // The parent keys this component by input. Editing the text or leaving the
  // page must disarm the next request, even if the current one is in flight.
  useLayoutEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [],
  )

  if (links.length < 2) return null
  const pending = links.filter((link) => !statuses[link] || statuses[link] === 'cancelled')
  const failed = links.filter((link) => statuses[link] === 'failed')
  // Public downloads allow two active preparations per visitor. Album saves
  // always need a gesture for each share sheet.
  const next = (pending.length ? pending : failed).slice(0, album ? 1 : 2)
  const running = links.some((link) => statuses[link] === 'running')
  const startLabel = !next.length
    ? '队列已处理'
    : !pending.length
      ? '重试失败项'
      : album
        ? '解析下一条'
        : (pending.length === links.length ? '按顺序下载' : '继续下载') +
          ' · ' +
          next.length +
          ' 条'

  async function start(batch: string[], quick: boolean) {
    if (busy || active.current || !batch.length) return
    const controller = new AbortController()
    active.current = controller
    setCanPause(batch.length > 1)
    try {
      await runLinks(
        batch,
        quick,
        run,
        (link, status) => {
          if (active.current !== controller) return
          if (link === batch.at(-1)) setCanPause(false)
          setStatuses((current) => ({ ...current, [link]: status }))
        },
        controller.signal,
      )
    } finally {
      if (active.current === controller) {
        active.current = null
        setCanPause(false)
      }
    }
  }

  return (
    <section className="md-link-queue" aria-label="链接队列">
      <div>
        <strong role="status">
          去重后 {links.length} 条 · 待处理 {pending.length}
        </strong>
        {canPause ? (
          <button
            type="button"
            onClick={() => {
              active.current?.abort()
              setCanPause(false)
            }}
          >
            暂停后续
          </button>
        ) : (
          <button
            type="button"
            className="md-primary"
            data-queue-start
            disabled={busy || running || !next.length}
            onClick={() => void start(next, !album)}
          >
            {running ? '正在处理…' : startLabel}
          </button>
        )}
      </div>
      <p>
        {album
          ? '每次解析一条，完成下方的保存操作后再继续。'
          : '每次最多请求 2 条。需要选图或选择分 P 时暂停，下载进度请看浏览器下载列表。'}
      </p>
      <ol>
        {links.map((link, index) => {
          const status = statuses[link]
          const action = status === 'failed' ? '重试' : '预览'
          return (
            <li key={link}>
              <span>
                {index + 1}. {linkLabel(link)}
              </span>
              <small data-status={status}>{status ? labels[status] : '待处理'}</small>
              <button
                type="button"
                disabled={busy || running}
                aria-label={action + '第 ' + (index + 1) + ' 条'}
                onClick={() => void start([link], status === 'failed' && !album)}
              >
                {action}
              </button>
            </li>
          )
        })}
      </ol>
    </section>
  )
}
