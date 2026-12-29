import { useLayoutEffect, useRef, useState, type PointerEvent as Pointer } from 'react'
import { Link } from 'react-router-dom'
import {
  StarIcon,
  MagnifyingGlassIcon,
  ArrowTopRightIcon as ArrowUpRightIcon,
  HamburgerMenuIcon as ListIcon,
  CornersIcon as CornersOutIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Cross2Icon as XIcon,
} from '@radix-ui/react-icons'
import { Search, Souvenir } from '../components/HomeDialogs'
import { useBackLayer, useHomeStill } from '../../../shared/mobile/back'
import { startStudio } from '../../../shared/ui/studio/motion'
import { shortcuts as entries } from '../../../shared/data/products'
import base from '../../../assets/studio/studio.webp'
import still from '../../../assets/studio/awake.webp'
import './toolbox.css'

function MenuLinks({ close }: { close?: () => void }) {
  return (
    <>
      <Link to="/works" onClick={close}>
        全部产品
      </Link>
      <Link to="/about" onClick={close}>
        关于
      </Link>
    </>
  )
}
export function HomePage() {
  const restored = useHomeStill()
  const stage = useRef<HTMLElement>(null),
    dialog = useRef<HTMLDialogElement>(null),
    studio = useRef<ReturnType<typeof startStudio> | null>(null)
  const [menu, openMenu] = useState(false)
  // A selected illustration (including the initial camera) isn't a completed tap.
  const [ready, setReady] = useState<number | null>(null)
  const touchClick = useRef<'preview' | 'enter' | null>(null)
  const [modal, setModal] = useState<'search' | 'photo' | null>(null)
  const post = useRef<HTMLDialogElement>(null),
    shotTimer = useRef(0),
    down = useRef<{
      pointer: number
      x: number
      y: number
      pose: number
      cancelled: boolean
    } | null>(null),
    swipe = useRef(-500)
  useBackLayer(menu ? 1 : 0, () => openMenu(false), 20)
  useBackLayer(
    modal ? 1 : 0,
    () => {
      const active = modal === 'search' ? dialog : post
      active.current?.close()
      setModal(null)
    },
    30,
  )
  function nextPose(direction: number) {
    setReady(null)
    const active = Number(stage.current?.dataset.active ?? 2)
    const here = entries.findIndex((entry) => entry.pose === active)
    studio.current?.choose(entries[(here + direction + entries.length) % entries.length].pose, true)
  }
  // Use the actual input device so mouse and keyboard links on a touch laptop
  // keep their native activation. A browser can omit click after a touch preview.
  function startTouch(e: Pointer<HTMLElement>) {
    if (e.pointerType === 'mouse' || !e.isPrimary) return
    swipe.current = -500
    down.current = {
      pointer: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      pose: Number(stage.current?.dataset.active ?? 2),
      cancelled: false,
    }
  }
  function cancelPreview() {
    setReady(null)
    const gesture = down.current
    if (!gesture) return
    swipe.current = performance.now()
    if (Number(stage.current?.dataset.active) !== gesture.pose)
      studio.current?.choose(gesture.pose, true)
    down.current = null
  }
  function touchTool(e: Pointer<HTMLAnchorElement>, index: number) {
    if (e.pointerType === 'mouse' || !e.isPrimary) return
    startTouch(e)
    if (e.pointerType === 'touch') {
      touchClick.current = 'preview'
      if (ready === index) return
    }
    studio.current?.choose(index, true)
  }
  function trackTool(e: Pointer<HTMLAnchorElement>) {
    const gesture = down.current
    if (
      gesture &&
      gesture.pointer === e.pointerId &&
      Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) > 13
    ) {
      gesture.cancelled = true
    }
  }
  function endTool(e: Pointer<HTMLAnchorElement>, index: number) {
    if (down.current?.pointer !== e.pointerId) return
    trackTool(e)
    if (down.current.cancelled) return cancelPreview()
    down.current = null
    if (e.pointerType === 'touch') {
      const enter = ready === index
      touchClick.current = enter ? 'enter' : 'preview'
      setReady(enter ? null : index)
    }
  }
  function swipeStart(e: Pointer<HTMLButtonElement>) {
    if (e.pointerType === 'mouse' || !e.isPrimary) return
    startTouch(e)
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  function swipeEnd(e: Pointer<HTMLButtonElement>) {
    if (!down.current || down.current.pointer !== e.pointerId || e.pointerType === 'mouse') return
    const x = e.clientX - down.current.x,
      y = e.clientY - down.current.y
    down.current = null
    if (Math.hypot(x, y) > 13) swipe.current = performance.now()
    if (Math.abs(x) > 32 && Math.abs(x) > Math.abs(y) * 1.36) nextPose(x > 0 ? -1 : 1)
  }
  function portrait() {
    if (performance.now() - swipe.current < 300 || shotTimer.current) return
    studio.current?.poseAction()
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    shotTimer.current = window.setTimeout(
      () => {
        shotTimer.current = 0
        if (!dialog.current?.open && post.current && !post.current.open) {
          post.current.showModal()
          setModal('photo')
        }
      },
      reduce ? 0 : 355,
    )
  }
  function openSearch() {
    setReady(null)
    openMenu(false)
    if (dialog.current && !dialog.current.open) {
      dialog.current.showModal()
      setModal('search')
    }
    dialog.current?.querySelector('input')?.focus()
  }
  useLayoutEffect(() => {
    const node = stage.current!
    if (restored) {
      const canvas = node.querySelector('canvas')!
      canvas.width = restored.canvas.width
      canvas.height = restored.canvas.height
      canvas.getContext('2d')?.drawImage(restored.canvas, 0, 0)
      node.querySelector('.mascot')!.classList.add('ready')
    }
    const actor = startStudio(node)
    document.title = '菜包宇宙'
    studio.current = actor
    function keyboard(e: KeyboardEvent) {
      if (post.current?.open) return
      if (
        (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) ||
        (e.key === '/' && !dialog.current?.open)
      ) {
        e.preventDefault()
        openSearch()
      }
      if (e.key === 'Escape') {
        setReady(null)
        openMenu(false)
      }
    }
    document.addEventListener('keydown', keyboard)
    return () => {
      clearTimeout(shotTimer.current)
      actor.destroy()
      studio.current = null
      document.removeEventListener('keydown', keyboard)
    }
  }, [])
  return (
    <>
      <Link
        className="skip"
        to="#content"
        onClick={() => document.getElementById('content')?.focus({ preventScroll: true })}
      >
        跳到正文
      </Link>
      <main
        id="content"
        tabIndex={-1}
        className="studio"
        data-home-stage=""
        aria-label="菜包宇宙"
        ref={stage}
        data-pose={restored?.pose ?? 2}
        data-active={restored?.pose ?? 2}
        data-resumed={restored ? '' : undefined}
        onPointerDownCapture={(e) => {
          touchClick.current = null
          if (!e.isPrimary) return cancelPreview()
          if (
            e.pointerType !== 'touch' ||
            !(e.target as Element).closest(`.home-tool[data-index="${ready}"]`)
          ) {
            setReady(null)
          }
        }}
        onClickCapture={(e) => {
          if (menu && !(e.target as Element).closest('header')) openMenu(false)
        }}
      >
        <img src={base} className="home-set" alt="" draggable="false" fetchPriority="high" />
        <header>
          <a
            className="home-identity"
            href="./"
            aria-label="菜包宇宙，重播开场"
            onClick={(e) => {
              e.preventDefault()
              openMenu(false)
              studio.current?.home()
            }}
          >
            <StarIcon aria-hidden="true" />
            <span>
              菜包宇宙<small>CAIBAO UNIVERSE</small>
            </span>
          </a>
          <nav className="home-wide" aria-label="主导航">
            <MenuLinks />
          </nav>
          <button
            type="button"
            className="home-square home-search"
            title="搜索工具 (⌘ / Ctrl + K)"
            aria-label="搜索工具"
            onClick={openSearch}
          >
            <MagnifyingGlassIcon aria-hidden="true" />
          </button>
          <button
            className="home-smallnav home-square"
            type="button"
            aria-label={menu ? '收起导航' : '打开导航'}
            aria-expanded={menu}
            aria-controls="shortnav"
            onClick={() => openMenu(!menu)}
          >
            {menu ? <XIcon /> : <ListIcon />}
          </button>
          <nav
            className="home-shortnav"
            data-skip-snapshot=""
            id="shortnav"
            aria-label="手机导航"
            hidden={!menu}
            data-back-surface={menu ? '' : undefined}
          >
            <MenuLinks close={() => openMenu(false)} />
          </nav>
        </header>
        <div className="home-desk" aria-hidden="true">
          <img className="home-stock" alt="" src={base} draggable="false" />
          <div className="home-paper stock-middle">
            <img src={base} alt="" draggable="false" />
          </div>
          <div className="home-paper stock-lower">
            <img src={base} alt="" draggable="false" />
          </div>
          <div className="home-paper selected-fitness">
            <img src={base} alt="" draggable="false" />
          </div>
          <div className="home-paper selected-one">
            <img src={base} alt="" draggable="false" />
          </div>
          <div className="home-paper selected-two">
            <img src={base} alt="" draggable="false" />
          </div>
          <div className="home-paper neutral-three">
            <img src={base} alt="" draggable="false" />
          </div>
        </div>
        <nav aria-label="工具快捷入口" className="home-tools">
          {entries.map((entry, index) => (
            <Link
              key={entry.code}
              data-index={entry.pose}
              data-tap-ready={ready === entry.pose ? '' : undefined}
              className="home-tool"
              to={entry.href}
              aria-label={entry.label}
              onPointerDown={(e) => touchTool(e, entry.pose)}
              onPointerMove={trackTool}
              onPointerUp={(e) => endTool(e, entry.pose)}
              onPointerCancel={cancelPreview}
              onClick={(e) => {
                const action = touchClick.current
                touchClick.current = null
                const touch = (e.nativeEvent as PointerEvent).pointerType === 'touch'
                if (
                  (touch && action !== 'enter') ||
                  (e.detail > 0 &&
                    (action === 'preview' || performance.now() - swipe.current < 450))
                )
                  e.preventDefault()
              }}
              onPointerEnter={(e) => {
                if (e.pointerType !== 'touch') {
                  setReady(null)
                  studio.current?.choose(entry.pose)
                }
              }}
              onFocus={(e) => {
                if (e.target.matches(':focus-visible')) studio.current?.choose(entry.pose, true)
              }}
            >
              <span className="home-num">0{index + 1}</span>
              <span className="home-name">
                {entry.label}
                <small>{ready === entry.pose ? '再点一次进入' : entry.code}</small>
              </span>
              <ArrowUpRightIcon className="home-go" aria-hidden="true" />
            </Link>
          ))}
        </nav>
        <div className="touch-poses" role="group" aria-label="切换小菜包的动作">
          <button type="button" aria-label="上一个动作" onClick={() => nextPose(-1)}>
            <ChevronLeftIcon />
          </button>
          <button type="button" aria-label="下一个动作" onClick={() => nextPose(1)}>
            <ChevronRightIcon />
          </button>
        </div>
        <button
          type="button"
          className="mascot"
          data-home-portrait=""
          data-no-back=""
          aria-label="点小菜包，获得一张拍立得"
          aria-haspopup="dialog"
          onPointerDown={swipeStart}
          onPointerUp={swipeEnd}
          onPointerCancel={cancelPreview}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
            e.preventDefault()
            nextPose(e.key === 'ArrowRight' ? 1 : -1)
          }}
          onClick={portrait}
        >
          <img src={still} alt="" className="stand-in" draggable="false" fetchPriority="high" />
          <canvas aria-hidden="true" width="936" height="940" />
        </button>
        <div className="reticle" aria-hidden="true">
          <CornersOutIcon preserveAspectRatio="none" />
        </div>
      </main>
      <Search
        innerRef={dialog}
        onClose={() => setModal((value) => (value === 'search' ? null : value))}
      />
      <Souvenir
        innerRef={post}
        onClose={() => setModal((value) => (value === 'photo' ? null : value))}
      />
    </>
  )
}
