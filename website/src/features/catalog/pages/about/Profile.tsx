import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  ArrowDownIcon,
  CornersIcon,
  MoonIcon,
  ReloadIcon,
  StarFilledIcon,
  VideoIcon,
} from '@radix-ui/react-icons'
import { Link } from 'react-router-dom'
import { StudioBuddy } from '../../../../shared/ui/studio/StudioBuddy'
import asleep from '../../../../assets/studio/about/nap.webp'
import adjusting from '../../../../assets/studio/about/stars.webp'
import yawning from '../../../../assets/studio/about/yawn.webp'
import desk from '../../../../assets/studio/about/studio.webp'

const lines = {
  watch: (
    <>
      我没有睡着呀，
      <br />
      我只是在等
      <br className="wide-break" />
      视频导出……
    </>
  ),
  age: (
    <>
      明年也是二十岁。
      <br />
      我跟日历说好啦！
    </>
  ),
  tuft: (
    <>
      欸？
      <br />
      它又自己翘起来啦！
    </>
  ),
  stars: (
    <>
      一颗管灵感，
      <br />
      另一颗……管赖床。
    </>
  ),
  lens: (
    <>
      看这里，三、二、一！
      <br />
      咔嚓！
    </>
  ),
  yawn: (
    <>
      等一下下，
      <br />
      马上就好……哈啊……
    </>
  ),
  sleep: <>呼……</>,
  stir: <>嗯……？</>,
  wake: <>诶……你还在呀？</>,
}
type Mood = keyof typeof lines
type Action = 'tuft' | 'stars' | 'lens' | 'age' | 'yawn'

function usePortrait() {
  const portrait = useRef<HTMLDivElement>(null)
  const [mood, setMood] = useState<Mood>('watch')
  const sleeping = mood === 'sleep' || mood === 'stir'
  const firstMove = useRef({ x: 0, y: 0 })

  useEffect(() => {
    const actor = portrait.current
    if (!actor) return
    const events = new AbortController()
    const opts = { signal: events.signal, passive: true }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    let timer = 0
    let onScreen = false
    function schedule() {
      clearTimeout(timer)
      if (document.hidden || !onScreen || reduced.matches) return
      timer = window.setTimeout(() => {
        if (!document.body.classList.contains('menu-open')) setMood('yawn')
      }, 18000)
    }
    function move(e: PointerEvent) {
      if (e.pointerType === 'touch') return
      if (mood === 'sleep') {
        firstMove.current = { x: e.clientX, y: e.clientY }
        setMood('stir')
      } else if (mood === 'stir' && actor?.contains(e.target as Node)) {
        const { x, y } = firstMove.current
        if (Math.hypot(e.clientX - x, e.clientY - y) > 18) setMood('wake')
      }
    }
    if (mood === 'watch') {
      const observer = new IntersectionObserver(
        ([entry]) => {
          onScreen = entry.intersectionRatio >= 0.45
          schedule()
        },
        { threshold: [0, 0.45] },
      )
      observer.observe(actor)
      events.signal.addEventListener('abort', () => observer.disconnect())
      for (const name of ['pointermove', 'pointerdown', 'keydown', 'scroll']) {
        window.addEventListener(name, schedule, opts)
      }
      document.addEventListener('visibilitychange', schedule, opts)
      reduced.addEventListener('change', schedule, opts)
    } else if (sleeping) {
      window.addEventListener('pointermove', move, opts)
      window.addEventListener(
        'keydown',
        (e) => {
          if (e.key === 'Escape') setMood('wake')
        },
        opts,
      )
    } else if (mood === 'yawn') {
      timer = window.setTimeout(() => setMood('sleep'), reduced.matches ? 50 : 1080)
    } else {
      timer = window.setTimeout(() => setMood('watch'), mood === 'stars' ? 1850 : 2400)
    }
    return () => {
      clearTimeout(timer)
      events.abort()
    }
  }, [mood, sleeping])

  function action(which: Action) {
    return {
      onPointerEnter(e: ReactPointerEvent<HTMLButtonElement>) {
        if (e.pointerType !== 'touch' && !sleeping) setMood(which)
      },
      onClick() {
        setMood(sleeping && which === 'yawn' ? 'wake' : which)
      },
    }
  }
  return { portrait, mood, sleeping, action, wake: () => setMood('wake') }
}

export function Profile() {
  const { portrait, mood, sleeping, action, wake } = usePortrait()
  const altPose = sleeping || mood === 'yawn' || mood === 'stars'
  const gesture =
    mood === 'lens' || mood === 'tuft' || mood === 'wake' ? mood : altPose ? 'pause' : 'watch'

  // Keep the original drawing in place until the alternate cel has arrived.
  const [loaded, setLoaded] = useState({ stars: false, yawn: false, nap: false })
  const canSwap = sleeping ? loaded.nap : mood === 'yawn' ? loaded.yawn : loaded.stars

  return (
    <section className="diary-cover" aria-labelledby="character-name" data-mood={mood}>
      <img className="diary-room" src={desk} alt="" fetchPriority="high" />
      <div className="diary-desk">
        <div className="diary-sheet">
          <div className="diary-stamp">
            <span>
              <VideoIcon aria-hidden="true" /> 角色档案
            </span>
            <span lang="en">No. 001</span>
          </div>
          <h1 id="character-name">
            瞌睡小菜包
            <StarFilledIcon aria-hidden="true" />
          </h1>
          <p className="diary-name" lang="en">
            Sleepy Caibao
          </p>
          <dl className="diary-facts">
            <div>
              <dt>物种</dt>
              <dd>
                人类女孩<small>（疑似混有少量猫科基因）</small>
              </dd>
            </div>
            <div>
              <dt>年龄</dt>
              <dd>
                <button
                  type="button"
                  className="diary-age"
                  aria-label="永远的 20 岁，转一下年龄"
                  {...action('age')}
                >
                  永远的
                  <span aria-hidden="true">
                    <b>
                      20
                      <br />
                      21
                      <br />
                      18
                      <br />
                      22
                      <br />
                      19
                      <br />
                      20
                    </b>
                  </span>
                  岁 <ReloadIcon aria-hidden="true" />
                </button>
              </dd>
            </div>
            <div>
              <dt>身份</dt>
              <dd>菜包宇宙首席摄影师兼唯一员工</dd>
            </div>
            <div>
              <dt>爱好</dt>
              <dd>拍摄、剪辑、发呆，研究奇怪的小东西</dd>
            </div>
            <div>
              <dt>特殊能力</dt>
              <dd>
                <button
                  type="button"
                  className="diary-nap"
                  aria-pressed={sleeping}
                  {...action('yawn')}
                >
                  <MoonIcon aria-hidden="true" />
                  {sleeping ? '已经睡着啦，叫醒她' : '随时随地找到舒服的睡姿'}
                </button>
              </dd>
            </div>
            <div>
              <dt>弱点</dt>
              <dd>早八，还有只剩 1% 电量的设备</dd>
            </div>
          </dl>
          <div className="diary-bottom">
            <small>原创角色 · 设定均为虚构</small>
            <Link to="#story" className="diary-read">
              读她的故事 <ArrowDownIcon aria-hidden="true" />
            </Link>
          </div>
        </div>
        <div className="diary-portrait" ref={portrait}>
          <div className="diary-voice" role="status" aria-atomic="true">
            <span key={mood}>{lines[mood]}</span>
          </div>
          <div
            className="diary-actor"
            data-no-back=""
            role="group"
            aria-label="和拿着小摄像机、戴着两枚星星发卡的小菜包打招呼"
          >
            <StudioBuddy slug="caibo-recorder" gesture={altPose && !canSwap ? 'watch' : gesture} />
            <img
              className="diary-cel diary-pins"
              src={adjusting}
              onLoad={() => setLoaded((prev) => ({ ...prev, stars: true }))}
              fetchPriority="low"
              alt=""
              draggable={false}
            />
            <img
              className="diary-cel diary-yawn"
              src={yawning}
              onLoad={() => setLoaded((prev) => ({ ...prev, yawn: true }))}
              fetchPriority="low"
              alt=""
              draggable={false}
            />
            <div className="diary-sleep" aria-hidden="true">
              <img
                src={asleep}
                onLoad={() => setLoaded((prev) => ({ ...prev, nap: true }))}
                fetchPriority="low"
                alt=""
                draggable={false}
              />
              <img src={asleep} fetchPriority="low" alt="" draggable={false} />
              <i>z</i>
              <i>z</i>
              <i>Z</i>
            </div>
            {sleeping ? (
              <button
                type="button"
                className="diary-hit hit-wake"
                onClick={wake}
                aria-label="轻轻叫醒小菜包"
              />
            ) : (
              <>
                <button
                  type="button"
                  className="diary-hit hit-tuft"
                  aria-label="碰一碰小菜包的呆毛"
                  {...action('tuft')}
                />
                <button
                  type="button"
                  className="diary-hit hit-stars"
                  aria-label="摸一摸星星发卡"
                  {...action('stars')}
                />
                <button
                  type="button"
                  className="diary-hit hit-lens"
                  aria-label="让小菜包按下快门"
                  {...action('lens')}
                  onPointerMove={(event) => {
                    if (event.pointerType === 'touch') return
                    const rect = event.currentTarget.getBoundingClientRect()
                    event.currentTarget.style.setProperty('--x', event.clientX - rect.x + 'px')
                    event.currentTarget.style.setProperty('--y', event.clientY - rect.y + 'px')
                  }}
                >
                  <CornersIcon aria-hidden="true" />
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}
