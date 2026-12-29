import { useState, type RefObject } from 'react'
import { Link } from 'react-router-dom'
import {
  MagnifyingGlassIcon,
  ArrowTopRightIcon as ArrowUpRightIcon,
  Cross2Icon as XIcon,
  DownloadIcon as DownloadSimpleIcon,
} from '@radix-ui/react-icons'
import { inQuickAccess, useWorks } from '../lib/catalog'
import { matchesToolSearch } from '../lib/tool-search'
import { shortcuts as entries } from '../../../shared/data/products'
import printURL from '../../../assets/studio/catch.webp'
const labels = ['全部', '在线工具', '桌面软件']
type DialogRef = RefObject<HTMLDialogElement | null>
type DialogProps = { innerRef: DialogRef; onClose: () => void }
export function Search({ innerRef, onClose }: DialogProps) {
  const [value, setValue] = useState('')
  const [category, setCategory] = useState(0)
  const reset = () => {
    setValue('')
    setCategory(0)
  }
  const visible = useWorks()
    .filter(inQuickAccess)
    .map((work) => ({
      ...work,
      group: work.appPath ? 1 : 2,
      description: entries.find((entry) => entry.slug === work.slug)?.description ?? work.tagline,
    }))
    .filter(
      (tool) =>
        (!category || category === tool.group) &&
        matchesToolSearch(tool, labels[tool.group], value),
    )
  return (
    <dialog
      ref={innerRef}
      className="finder"
      aria-label="搜索工具"
      onClose={() => {
        reset()
        onClose()
      }}
      onClick={(e) => {
        if (e.currentTarget === e.target) e.currentTarget.close()
      }}
    >
      <div className="find-inner">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            innerRef.current?.querySelector('a')?.click()
          }}
        >
          <MagnifyingGlassIcon aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索工具"
            placeholder="搜工具或平台"
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <button
            className="home-square"
            type="button"
            aria-label="关闭搜索"
            onClick={() => innerRef.current?.close()}
          >
            <XIcon />
          </button>
        </form>
        <div className="find-categories" role="group" aria-label="按类别筛选">
          {labels.map((label, i) => (
            <button
              key={label}
              type="button"
              aria-pressed={category === i}
              onClick={() => setCategory(i)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="home-results">
          {visible.map((tool) => (
            <Link
              key={tool.slug}
              to={tool.appPath ?? '/works/' + tool.slug}
              onClick={() => innerRef.current?.close()}
            >
              <span>
                {tool.name}
                <small>{tool.description}</small>
              </span>
              <ArrowUpRightIcon />
            </Link>
          ))}
          {!visible.length && (
            <div className="noresult" role="status">
              没有匹配的工具。<button onClick={reset}>查看全部</button>
            </div>
          )}
        </div>
      </div>
    </dialog>
  )
}

export function Souvenir({ innerRef, onClose }: DialogProps) {
  return (
    <dialog
      className="souvenir"
      onClose={onClose}
      ref={innerRef}
      aria-label="小菜包的拍立得"
      onClick={(e) => {
        if (e.target === e.currentTarget) innerRef.current?.close()
      }}
    >
      <img
        loading="lazy"
        width="1122"
        height="1402"
        src={printURL}
        draggable="false"
        alt="小菜包抱住了鼠标光标，笑着说，抓到你啦！"
      />
      <div className="print-actions">
        <button type="button" aria-label="收起照片" onClick={() => innerRef.current?.close()}>
          <XIcon />
        </button>
        <a href={printURL} download="菜包宇宙-抓到你啦.webp">
          <DownloadSimpleIcon />
          保存照片
        </a>
      </div>
    </dialog>
  )
}
